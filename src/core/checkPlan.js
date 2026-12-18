'use strict'
/**
 * 分批测活选源：按状态分级 TTL + 配额制 + checkedAt 升序轮转 + nextCheckAt 领取。
 * 纯逻辑，不改测活引擎（checker.js），只决定"这一批测谁"。
 *
 * 分级 TTL（天）：ok 7 / weak 3 / dead+invalid 30(墓碑) / pending 立即 / 引擎测不了的不参与。
 * 配额（清理期）：pending 70% / 复检(expired ok) 20% / weak与退避到期 10%。
 * 领取：选中后立即把 health.nextCheckAt 推到未来，防止一批没测完被下批重复领取。
 */

const TTL_DAYS = { ok: 7, weak: 3, dead: 30, invalid: 30 }
const DAY_MS = 86400000
// 不参与常规轮测：引擎能力边界类
const SKIP_STATUSES = new Set(['needs_interaction', 'unsupported', 'js_error', 'uncheckable', 'blocked'])

function health(s) { return (s && s._meta && s._meta.health) || {} }

/**
 * 判定一条源此刻是否该测、属于哪一层。
 * @returns {null|'pending'|'retry'|'expiredOk'|'expiredWeak'|'tombstone'} null=本轮不测
 */
function dueKind(s, cfg, now) {
  now = Number(now) || Date.now()
  const h = health(s)
  const st = h.status || 'pending'
  const ttl = cfg && cfg.ttlDays ? cfg.ttlDays : TTL_DAYS
  const tombstoneDays = (cfg && cfg.tombstoneDays) || 30

  // 瞬时失败退避未到期 → 不测（checker 也会跳过，这里先筛掉以免占配额）
  if (Number(h.retryAfterHours) > 0 && Number(h.lastFailAt) > 0) {
    if (now - Number(h.lastFailAt) < Number(h.retryAfterHours) * 3600000) return null
    return 'retry' // 退避到期，该复查
  }
  // 领取冷却：上一批刚领走、还没到 nextCheckAt → 不重复领
  if (Number(h.nextCheckAt) > 0 && Number(h.nextCheckAt) > now) return null

  if (st === 'pending') return 'pending'
  if (SKIP_STATUSES.has(st)) return null
  if (st === 'ok' || st === 'weak') {
    const checkedAt = Number(h.checkedAt) || 0
    const days = (st === 'ok') ? (ttl.ok || 7) : (ttl.weak || 3)
    if (!checkedAt || now - checkedAt >= days * DAY_MS) return st === 'ok' ? 'expiredOk' : 'expiredWeak'
    return null
  }
  if (st === 'dead' || st === 'invalid') {
    const checkedAt = Number(h.checkedAt) || 0
    if (!checkedAt || now - checkedAt >= (ttl[st] || tombstoneDays) * DAY_MS) return 'tombstone'
    return null
  }
  return null
}

/**
 * 选出这一批要测的源。配额制：清理期 pending 优先，稳态期复检优先。
 * 同层内按 checkedAt 升序（最旧先，未测=0排最前），保证轮转、测完自动沉底。
 * @param {Array} pool 全池（不修改）
 * @param {object} cfg { batchSize, ttlDays, tombstoneDays, quota:{pending,expired,recheck}, pendingSteadyThreshold }
 * @returns {Array} 选中的源（原对象引用）
 */
function selectCheckTargets(pool, cfg, now) {
  now = Number(now) || Date.now()
  cfg = cfg || {}
  const batchSize = Math.max(1, Number(cfg.batchSize) || 150)
  const groups = { pending: [], retry: [], expiredOk: [], expiredWeak: [], tombstone: [] }
  for (const s of pool || []) {
    const k = dueKind(s, cfg, now)
    if (k) groups[k].push(s)
  }
  const byOld = (a, b) => (Number(health(a).checkedAt) || 0) - (Number(health(b).checkedAt) || 0)
  for (const k of Object.keys(groups)) groups[k].sort(byOld)

  // 稳态判定：pending 少于阈值时切换到"复检优先"
  const steady = groups.pending.length < (Number(cfg.pendingSteadyThreshold) || 200)
  const q = cfg.quota || {}
  const qp = steady ? (q.steadyPending != null ? q.steadyPending : 0.2) : (q.cleanPending != null ? q.cleanPending : 0.7)
  const qe = steady ? (q.steadyExpired != null ? q.steadyExpired : 0.6) : (q.cleanExpired != null ? q.cleanExpired : 0.2)
  // 余量给 weak/tombstone/retry
  const wantPending = Math.round(batchSize * qp)
  const wantExpired = Math.round(batchSize * qe)

  const picked = []
  const take = (arr, n) => { const got = arr.splice(0, Math.max(0, n)); for (const s of got) picked.push(s) }
  // 先按比例取三类，再用剩余名额补齐（避免某类不足时批次不满）
  take(groups.pending, wantPending)
  take(groups.expiredOk, wantExpired)
  take(groups.retry, batchSize - picked.length) // 退避到期优先补位
  take(groups.expiredWeak, batchSize - picked.length)
  take(groups.pending, batchSize - picked.length)
  take(groups.expiredOk, batchSize - picked.length)
  take(groups.tombstone, batchSize - picked.length)
  return picked.slice(0, batchSize)
}

/**
 * 领取标记：把选中项的 nextCheckAt 推到未来（默认 24h），防重复领取。
 * 直接改源对象的 _meta.health，调用方随后 savePool。
 */
function markClaimed(items, now, cooldownMs) {
  now = Number(now) || Date.now()
  const cd = Number(cooldownMs) || 24 * 3600000
  let n = 0
  for (const s of items || []) {
    s._meta = s._meta || {}
    s._meta.health = s._meta.health || {}
    s._meta.health.nextCheckAt = now + cd
    n++
  }
  return n
}

module.exports = { dueKind, selectCheckTargets, markClaimed, TTL_DAYS, SKIP_STATUSES }
