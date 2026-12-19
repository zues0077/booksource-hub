'use strict'
/**
 * 定时调度器：采集 / 测活 / 发布三个独立低频任务，错峰启动。
 * - 只调度，业务逻辑由注入的 task 函数执行（web.js 注入），避免循环依赖。
 * - 状态（lastRun/fails/lastOk）持久化到 data/scheduler-state.json，进程重启可恢复、到期补跑。
 * - 决策接 schedule.planNext（配额/代理健康/失败退避/到期补跑），不再用简化的 nextDelayMs 做生产决策。
 * - 支持 reconfigure：配置变更（间隔/开关）后热重建，无需重启容器。
 * - 默认全关（enabled=false），避免容器一跑就把上游打爆。
 */

const { pushLog } = require('./log')
const { planNext, adaptiveIntervalHours } = require('./schedule')

function createScheduler(store, cfg, opts) {
  opts = opts || {}
  const stateFile = opts.stateFile || (store.dataPath ? store.dataPath('scheduler-state.json') : null)
  const timers = new Map()
  const tasks = {}
  const intervals = {}
  const OFFSET = { collect: 0, check: 6, checkRss: 12, publish: 3, autoCheck: 45 } // 错峰分钟
  const BACKOFF = [1, 6, 24, 72, 168]

  function loadPersist() {
    if (!stateFile) return {}
    try { return store.readJson(stateFile, {}) } catch (e) { return {} }
  }
  function savePersist() {
    if (!stateFile) return
    try {
      const out = {}
      for (const name of Object.keys(state)) {
        const s = state[name]
        out[name] = { lastRun: s.lastRun, fails: s.fails, lastOk: s.lastOk, lastResult: s.lastResult }
      }
      store.atomicWriteJson(stateFile, out)
    } catch (e) { pushLog({ module: '调度', level: 'warn', msg: '调度状态落盘失败: ' + String(e.message).slice(0, 80) }) }
  }

  const persisted = loadPersist()
  const state = {}
  for (const name of ['collect', 'check', 'checkRss', 'publish', 'autoCheck']) {
    const p = persisted[name] || {}
    state[name] = {
      lastRun: Number(p.lastRun) || 0,
      fails: Number(p.fails) || 0,
      lastOk: p.lastOk || null,
      lastResult: p.lastResult || null,
      running: false
    }
  }

  // 兼容旧测试：保留简化退避计算
  function nextDelayMs(name, intervalHours) {
    const s = state[name]
    const base = Math.max(1, Number(intervalHours) || 24) * 3600 * 1000
    if (!s.fails) return base
    const mult = BACKOFF[Math.min(s.fails - 1, BACKOFF.length - 1)]
    return Math.max(base, mult * 3600 * 1000)
  }

  async function runTask(name) {
    const s = state[name]
    if (s.running || !tasks[name]) return
    s.running = true
    const startedAt = Date.now()
    pushLog({ module: '调度', level: 'info', msg: `${name} 定时任务启动` })
    let ok = false, errMsg = '', ret = null
    try {
      ret = await tasks[name]()
      ok = true
      s.fails = 0
      s.lastOk = startedAt
    } catch (e) {
      s.fails++
      errMsg = String(e.message || e).slice(0, 100)
      pushLog({ module: '调度', level: 'warn', msg: `${name} 失败(${s.fails}次): ${errMsg}` })
    } finally {
      s.running = false
      s.lastRun = Date.now()
      // 任务返回值（如 checkRss 的 {picked, checked, skipped}）保留进 lastResult，供自适应间隔与诊断使用
      const info = (ret && typeof ret === 'object') ? ret : null
      s.lastResult = ok
        ? Object.assign({ ok: true, attempts: s.fails }, info || {})
        : { ok: false, attempts: s.fails, error: errMsg }
      savePersist()
      scheduleOne(name)
    }
  }

  /** 按任务返回的到期量算本次实际间隔（adaptive 未开时就是固定 intervals[name]） */
  function effectiveInterval(name) {
    const base = intervals[name]
    const s = state[name]
    const info = s.lastResult || {}
    const adapted = adaptiveIntervalHours(base, {
      adaptive: opts.adaptive && opts.adaptive[name] && opts.adaptive[name].enabled === true,
      picked: info.picked,
      batchSize: opts.adaptive && opts.adaptive[name] && opts.adaptive[name].batchSize,
      minHours: opts.adaptive && opts.adaptive[name] && opts.adaptive[name].minHours,
      maxHours: opts.adaptive && opts.adaptive[name] && opts.adaptive[name].maxHours
    })
    return adapted
  }

  function scheduleOne(name) {
    clearTimeout(timers.get(name))
    if (!tasks[name]) return
    const s = state[name]
    // 用 planNext 决策：正常按间隔、失败退避、配额/代理健康分支、到期立即补跑
    // 间隔：checkRss 等开了 adaptive 的任务按本轮到期量自适应（积压→缩短，空闲→拉长）
    const usedHours = effectiveInterval(name)
    const plan = planNext({
      now: Date.now(),
      intervalHours: usedHours,
      lastRun: s.lastRun,
      lastResult: s.lastResult,
      quota: s.quota || null,
      proxyHealthy: !!(opts.proxyHealthy && opts.proxyHealthy())
    })
    const dueAt = Number(plan.dueAt) || Date.now()
    const offsetMs = (OFFSET[name] || 0) * 60000
    const delay = Math.max(0, dueAt - Date.now() + offsetMs)
    const t = setTimeout(() => runTask(name), delay)
    t.unref && t.unref()
    timers.set(name, t)
    const adapted = usedHours !== intervals[name] ? `（自适应 ${usedHours}h）` : ''
    pushLog({ module: '调度', level: 'info', msg: `${name} 计划：${plan.reason}${adapted}，${Math.round(delay / 60000)} 分钟后（${plan.kind}）` })
  }

  function start(newTasks, newIntervals) {
    Object.assign(tasks, newTasks || {})
    Object.assign(intervals, newIntervals || {})
    for (const name of Object.keys(tasks)) {
      if (!tasks[name] || !intervals[name]) continue
      scheduleOne(name)
    }
  }

  /** 配置变更后热重建：清旧 timer、替换任务与间隔、按新配置重排 */
  function reconfigure(newTasks, newIntervals, newAdaptive) {
    stop()
    if (newAdaptive !== undefined) opts.adaptive = newAdaptive
    // 清空不再启用的任务
    for (const name of Object.keys(tasks)) if (!(newTasks && newTasks[name])) delete tasks[name]
    start(newTasks, newIntervals)
    pushLog({ module: '调度', level: 'info', msg: '调度配置已热重建' })
  }

  function stop() {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }

  /** 设置某任务的配额状态（供 planNext 的 quota 分支使用） */
  function setQuota(name, quota) { if (state[name]) state[name].quota = quota }

  return { start, stop, reconfigure, scheduleOne, nextDelayMs, state, setQuota, savePersist, effectiveInterval }
}

module.exports = { createScheduler }
