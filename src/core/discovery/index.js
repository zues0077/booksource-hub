'use strict'
/**
 * 可插拔采集器框架（不局限 GitHub）。
 * 每个适配器实现 { id, label, tier, enabledByDefault, discover(ctx, opts) -> Promise<Candidate[]> }。
 * 所有候选结构统一，先进候选池 data/pool/candidates.json，人工审核通过才入正式池。
 *
 * 候选 Candidate = { id, target, kind, tier, origin, score, evidence, fetchedAt, raw }
 */

const store = require('../store')

const adapters = new Map()

function register(adapter) {
  if (!adapter || !adapter.id) throw new Error('采集器缺少 id')
  adapters.set(adapter.id, adapter)
}
function list() {
  return Array.from(adapters.values()).map(a => ({
    id: a.id, label: a.label || a.id, tier: a.tier == null ? 1 : a.tier,
    enabledByDefault: !!a.enabledByDefault, description: a.description || ''
  }))
}
function get(id) { return adapters.get(id) }

/** 候选池读写 */
function loadCandidates() { return store.readJson(store.dataPath('pool', 'candidates.json'), []) }
function saveCandidates(list) { store.atomicWriteJson(store.dataPath('pool', 'candidates.json'), list) }

/** 生成候选 id（target + origin 去重） */
function candidateId(target, origin) {
  const crypto = require('node:crypto')
  return crypto.createHash('sha256').update(String(origin || '') + '|' + String(target || '')).digest('hex').slice(0, 16)
}

/**
 * 把候选加入池（去重：同 id 更新证据，不重复）。
 */
function addCandidates(cands, origin) {
  const pool = loadCandidates()
  const byId = new Map(pool.map(c => [c.id, c]))
  let added = 0, updated = 0
  for (const c of cands) {
    if (!c || !c.target) continue
    const id = c.id || candidateId(c.target, c.origin || origin)
    const item = Object.assign({}, c, { id, origin: c.origin || origin, fetchedAt: c.fetchedAt || Date.now(), status: c.status || 'pending' })
    if (byId.has(id)) { Object.assign(byId.get(id), item, { id }); updated++ }
    else { byId.set(id, item); pool.push(item); added++ }
  }
  saveCandidates(pool)
  return { added, updated, total: pool.length }
}

/**
 * 运行某采集器；ctx 由 web 层注入（net/parser/dedupe/classifier/config/token）。
 * 预算：maxCandidates 上限、并发由各适配器自控（默认≤2）。
 */
async function runById(id, ctx, opts) {
  const a = adapters.get(id)
  if (!a) return { ok: false, error: '未知采集器：' + id }
  if (typeof a.discover !== 'function') return { ok: false, error: '采集器未实现 discover：' + id }
  try {
    const cands = await a.discover(ctx || {}, opts || {})
    const list = Array.isArray(cands) ? cands.slice(0, Number((opts && opts.maxCandidates) || 50)) : []
    const saved = addCandidates(list, id)
    return { ok: true, provider: id, found: list.length, candidates: list, ...saved }
  } catch (e) {
    return { ok: false, provider: id, error: String(e && e.message || e).slice(0, 200) }
  }
}

// 显式注册本期适配器。插槽（search/community/awesome）后期 register 即接入，不改主干。
register(require('./manual'))
register(require('./github'))
register(require('./webdir'))

module.exports = {
  register, list, get, loadCandidates, saveCandidates,
  candidateId, addCandidates, runById
}
