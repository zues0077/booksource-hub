'use strict'
/**
 * 分批测活选源：按状态分级 TTL + 配额制 + checkedAt 升序轮转 + nextCheckAt 领取。
 * 纯逻辑，不改测活引擎（checker.js），只决定"这一批测谁"。
 *
 * 分级 TTL（天）：ok 7 / weak 3 / dead+invalid 30(墓碑) / pending 立即 / 引擎测不了的不参与。
 * 配额（清理期）：pending 70% / 复检(expired ok) 20% / weak与退避到期 10%。
 * 领取：选中后立即把 health.nextCheckAt 推到未来，防止一批没测完被下批重复领取。
 */

const facets = require('./facets')

const DEFAULTS = {
  okTtlDays: 7, weakTtlDays: 3, deadTtlDays: 30, invalidTtlDays: 30,
  claimCooldownHours: 24,
  maxPerDomainPerBatch: 12,
  maxPerDomainPerDay: 40,
  pendingSteadyThreshold: 200,
  cleanPending: 0.7, cleanExpired: 0.2,
  steadyPending: 0.2, steadyExpired: 0.6
}
const DAY_MS = 86400000
// 不参与常规轮测：引擎能力边界类
const SKIP_STATUSES = new Set(['needs_interaction', 'unsupported', 'js_error', 'uncheckable', 'blocked'])

function health(s) { return (s && s._meta && s._meta.health) || {} }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }
// 当天日期键（本地 YYYYMMDD）
function dayKey(ms) { const d = new Date(ms || Date.now()); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate() }

// 每域每日已领取次数（跨天自动归零）
function claimedToday(s, now) {
  const h = health(s)
  return h.claimDay === dayKey(now) ? (Number(h.claimCount) || 0) : 0
}

/**
 * 判定一条源此刻是否该测、属于哪一层。
 * @returns {null|'pending'|'retry'|'expiredOk'|'expiredWeak'|'tombstone'} null=本轮不测
 */
function dueKind(s, cfg, now) {
  now = Number(now) || Date.now()
  const h = health(s)
  const st = h.status || 'pending'
  // 兼容旧的嵌套 ttlDays 和新的扁平字段
  const ttl = (cfg && cfg.ttlDays) || cfg || DEFAULTS
  const ttlOf = (k, def) => num(ttl[k + 'TtlDays'] != null ? ttl[k + 'TtlDays'] : ttl[k], def)
  const tombstoneDays = num(cfg && cfg.tombstoneDays, DEFAULTS.deadTtlDays)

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
    const days = ttlOf(st, st === 'ok' ? DEFAULTS.okTtlDays : DEFAULTS.weakTtlDays)
    if (!checkedAt || now - checkedAt >= days * DAY_MS) return st === 'ok' ? 'expiredOk' : 'expiredWeak'
    return null
  }
  if (st === 'dead' || st === 'invalid') {
    const checkedAt = Number(h.checkedAt) || 0
    if (!checkedAt || now - checkedAt >= ttlOf(st, tombstoneDays) * DAY_MS) return 'tombstone'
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
  const batchSize = Math.max(1, num(cfg.batchSize, 150))
  const maxBatch = num(cfg.maxPerDomainPerBatch, DEFAULTS.maxPerDomainPerBatch)
  const maxDay = num(cfg.maxPerDomainPerDay, DEFAULTS.maxPerDomainPerDay)
  const groups = { pending: [], retry: [], expiredOk: [], expiredWeak: [], tombstone: [] }
  for (const s of pool || []) {
    const k = dueKind(s, cfg, now)
    if (k) groups[k].push(s)
  }
  const byOld = (a, b) => (Number(health(a).checkedAt) || 0) - (Number(health(b).checkedAt) || 0)
  for (const k of Object.keys(groups)) groups[k].sort(byOld)

  // 稳态判定：pending 少于阈值时切换到"复检优先"
  const steady = groups.pending.length < num(cfg.pendingSteadyThreshold, DEFAULTS.pendingSteadyThreshold)
  const q = cfg.quota || {}
  const qp = steady ? num(q.steadyPending, DEFAULTS.steadyPending) : num(q.cleanPending, DEFAULTS.cleanPending)
  const qe = steady ? num(q.steadyExpired, DEFAULTS.steadyExpired) : num(q.cleanExpired, DEFAULTS.cleanExpired)
  // 余量给 weak/tombstone/retry
  const wantPending = Math.round(batchSize * qp)
  const wantExpired = Math.round(batchSize * qe)

  // 每域配额：同注册域名单批 ≤maxBatch、当日累计 ≤maxDay
  const domainCount = new Map()
  const dayCount = new Map()
  const picked = []
  const take = (arr, n) => {
    let got = 0
    for (const s of arr) {
      if (got >= n || picked.length >= batchSize) break
      const dom = facets.siteKey(s) || '_'
      const usedBatch = domainCount.get(dom) || 0
      const usedDay = dayCount.get(dom) || claimedToday(s, now)
      if (usedBatch >= maxBatch || usedDay >= maxDay) continue // 该域超限，跳过换下一条
      domainCount.set(dom, usedBatch + 1)
      dayCount.set(dom, usedDay + 1)
      picked.push(s)
      got++
    }
    // 从 group 移除已选中的，避免后续补齐重复
    const chosen = new Set(picked)
    for (let i = arr.length - 1; i >= 0; i--) if (chosen.has(arr[i])) arr.splice(i, 1)
  }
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
  const cd = Number(cooldownMs) > 0 ? Number(cooldownMs) : 24 * 3600000
  const dk = dayKey(now)
  let n = 0
  for (const s of items || []) {
    s._meta = s._meta || {}
    s._meta.health = s._meta.health || {}
    const h = s._meta.health
    h.nextCheckAt = now + cd
    // 每域每日计数：跨天归零，同天累加
    if (h.claimDay !== dk) { h.claimDay = dk; h.claimCount = 1 }
    else h.claimCount = (Number(h.claimCount) || 0) + 1
    n++
  }
  return n
}

module.exports = { dueKind, selectCheckTargets, markClaimed, DEFAULTS, SKIP_STATUSES, dayKey }
