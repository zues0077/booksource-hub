'use strict'
/**
 * 订阅源分批测活：锁外测一批 → 锁内"重读-合并-写回"。
 * 原因：原 checkRss 把整池串行测活（2820 条 × 每条最多 15s 超时）全包在 withLock('write:all') 里，
 * 一持就是 20+ 分钟，期间后台 36 处写接口（改分类/停用/拉黑/采集/发布/导入）全部排队超时。
 * 现在网络请求全在锁外；锁内只剩毫秒级的读-合并-写，管理操作随时能进锁。
 * 合并按 sourceUrl 定位、沿用 ruleHash 防旧结果覆盖（与原逻辑一致）。
 */

const DEFAULTS = { batchSize: 100, pauseMs: 300 }

// 进行中标记：锁不再串行测活后，定时任务与手动"测活订阅源"可能重叠 → 双倍上游请求+双倍写回
let inflight = false

function isRunning() { return inflight }

function sleep(ms) { return new Promise(res => setTimeout(res, ms)) }

/**
 * 把一批测活结果合并进"锁内刚重读的"池（原地修改）。
 * @param {Array} pool 最新读出的订阅池
 * @param {Array<{sourceUrl:string, health:Object, force?:boolean}>} items
 * @returns {{applied:number, skipped:number}}
 */
function mergeBatch(pool, items) {
  const byUrl = new Map()
  for (const s of (pool || [])) if (s && s.sourceUrl) byUrl.set(s.sourceUrl, s)
  let applied = 0, skipped = 0
  for (const it of (items || [])) {
    const s = byUrl.get(it.sourceUrl)
    if (!s) { skipped++; continue } // 测活期间被删掉了，不复活
    s._meta = s._meta || {}
    const prev = s._meta.rssHealth || {}
    // 规则改过的旧结果不覆盖新规则（保留原口径）；异常兜底结果 force 直接写
    if (it.force || !prev.ruleHash || prev.ruleHash === it.health.ruleHash) {
      s._meta.rssHealth = it.health
      applied++
    } else skipped++
  }
  return { applied, skipped }
}

/**
 * 分批跑完一批订阅源测活。
 * @param {object} o
 * @param {Function} o.loadPool    () => Array 读当前池（锁外读也是原子快照）
 * @param {Function} o.savePool    (arr) => void 写回整池（调用方保证在锁内）
 * @param {Function} o.withLock    (fn) => Promise 写锁包装
 * @param {Function} o.checkOne    (source, cfg) => Promise<health>
 * @param {object}   o.cfg         测活配置（cfg.check）
 * @param {string[]} [o.urls]      只测这些 sourceUrl（缺省=池里全部）
 * @param {number}   [o.batchSize] 每批条数（默认 100）
 * @param {number}   [o.pauseMs]   批间隔（默认 300ms，让出写锁给管理操作）
 * @param {number}   [o.jitterMs]  每条之间随机等待上限（手动测活沿用）
 * @param {Function} [o.onBatch]   每批完成回调 ({batch, checked, summary})
 * @returns {Promise<{checked:number, summary:Object, batches:number}>}
 */
async function runBatched(o) {
  if (inflight) return { checked: 0, summary: {}, batches: 0, skipped: 'inflight' }
  inflight = true
  try { return await runBatchedInner(o) } finally { inflight = false }
}

async function runBatchedInner(o) {
  const batchSize = Math.max(1, Number(o.batchSize) || DEFAULTS.batchSize)
  const pauseMs = o.pauseMs === undefined ? DEFAULTS.pauseMs : Math.max(0, Number(o.pauseMs) || 0)
  const jitterMs = Math.max(0, Number(o.jitterMs) || 0)

  let urls = Array.isArray(o.urls) ? o.urls.slice() : null
  if (!urls) {
    urls = []
    for (const s of (o.loadPool() || [])) if (s && s.sourceUrl) urls.push(s.sourceUrl)
  }

  const summary = {}
  let checked = 0, batches = 0

  for (let i = 0; i < urls.length; i += batchSize) {
    const slice = urls.slice(i, i + batchSize)
    const cur = o.loadPool() || []
    const byUrl = new Map()
    for (const s of cur) if (s && s.sourceUrl) byUrl.set(s.sourceUrl, s)

    const items = []
    for (const url of slice) {
      const s = byUrl.get(url)
      if (!s) continue // 测活期间被删掉了，跳过
      let health, force = false
      try {
        health = await o.checkOne(s, o.cfg)
      } catch (e) {
        // 单条异常隔离：坏源只标记自己（checkRssOne 本身兜底不抛，这里防御其它 checkOne 实现）
        health = { status: 'uncheckable', detail: '测活异常: ' + String((e && e.message) || e).slice(0, 80), checkedAt: Date.now() }
        force = true
      }
      items.push({ sourceUrl: url, health, force })
      checked++
      summary[health.status] = (summary[health.status] || 0) + 1
      if (jitterMs) await sleep(Math.floor(Math.random() * jitterMs))
    }

    if (items.length) {
      await o.withLock(async () => {
        const fresh = o.loadPool() || [] // 锁内重读，避免覆盖这期间的改分类/停用/删源
        mergeBatch(fresh, items)
        o.savePool(fresh)
      })
    }
    batches++
    if (typeof o.onBatch === 'function') o.onBatch({ batch: batches, checked, summary: Object.assign({}, summary) })
    if (pauseMs && i + batchSize < urls.length) await sleep(pauseMs)
  }
  return { checked, summary, batches }
}

module.exports = { runBatched, mergeBatch, isRunning, DEFAULTS }
