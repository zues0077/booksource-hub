'use strict'
/**
 * 定时调度器：采集 / 测活 / 发布三个独立低频任务，错峰启动。
 * - 只调度，业务逻辑由注入的 task 函数执行（web.js 注入），避免循环依赖。
 * - 沿用 schedule.js 的退避决策；失败按 1/6/24/72/168h 逐步拉长。
 * - 默认全关（enabled=false），由 config 或显式启动打开——避免容器一跑就把上游打爆。
 */

const { pushLog } = require('./log')

function createScheduler(store, cfg) {
  const timers = new Map()
  const state = {
    collect: { lastRun: 0, fails: 0, running: false },
    check: { lastRun: 0, fails: 0, running: false },
    checkRss: { lastRun: 0, fails: 0, running: false },
    publish: { lastRun: 0, fails: 0, running: false }
  }
  const BACKOFF = [1, 6, 24, 72, 168]

  function nextDelayMs(name, intervalHours) {
    const s = state[name]
    const base = Math.max(1, Number(intervalHours) || 24) * 3600 * 1000
    if (!s.fails) return base
    const mult = BACKOFF[Math.min(s.fails - 1, BACKOFF.length - 1)]
    return Math.max(base, mult * 3600 * 1000)
  }

  async function runTask(name, task, intervalHours) {
    const s = state[name]
    if (s.running) return
    s.running = true
    try {
      pushLog({ module: '调度', level: 'info', msg: `${name} 定时任务启动` })
      await task()
      s.fails = 0
      s.lastRun = Date.now()
      pushLog({ module: '调度', level: 'info', msg: `${name} 完成，下次 ${Math.round(nextDelayMs(name, intervalHours) / 3600000)}h 后` })
    } catch (e) {
      s.fails++
      pushLog({ module: '调度', level: 'warn', msg: `${name} 失败(${s.fails}次): ${String(e.message).slice(0, 100)}，退避到 ${BACKOFF[Math.min(s.fails - 1, BACKOFF.length - 1)]}h` })
    } finally {
      s.running = false
      scheduleOne(name, task, intervalHours)
    }
  }

  function scheduleOne(name, task, intervalHours) {
    clearTimeout(timers.get(name))
    // 错峰：各任务基础延迟加不同抖动，避免同时打上游
    const offset = { collect: 0, check: 6, checkRss: 12, publish: 3 }[name] || 0
    const delay = nextDelayMs(name, intervalHours) + offset * 60000
    const t = setTimeout(() => runTask(name, task, intervalHours), delay)
    t.unref && t.unref()
    timers.set(name, t)
  }

  function start(tasks, intervals) {
    for (const name of Object.keys(tasks)) {
      if (!tasks[name]) continue
      scheduleOne(name, tasks[name], intervals[name])
    }
  }

  function stop() {
    for (const t of timers.values()) clearTimeout(t)
    timers.clear()
  }

  return { start, stop, scheduleOne, nextDelayMs, state }
}

module.exports = { createScheduler }
