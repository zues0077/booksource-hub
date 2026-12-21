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
  // blocked 复用 weak 的短期复检（最可能自愈/稍修即用），不新增配置参数
  claimCooldownHours: 24,
  maxPerDomainPerBatch: 12,
  maxPerDomainPerDay: 40,
  pendingSteadyThreshold: 200,
  cleanPending: 0.7, cleanExpired: 0.2,
  steadyPending: 0.2, steadyExpired: 0.6
}
const DAY_MS = 86400000
// 不参与常规轮测：引擎能力边界类（blocked 不是能力边界，是"最可能自愈"的复检对象，已移出）
const SKIP_STATUSES = new Set(['needs_interaction', 'unsupported', 'js_error', 'uncheckable'])
// blocked 里的「解析层拒绝」原因：DNS 解析失败/私网回环。
// 这些不是站点反爬（能自愈的），而是本机解析不出/策略拒绝——复检多少钱都测不动，
// 得等域名真恢复或换出口，故给独立长 TTL（blockedDnsTtlDays，未配则沿用 weakTtlDays）。
// 分层（2026-12-20 容器内实测）：
//   - dns_no_such_host（ENOTFOUND/NXDOMAIN：系统明确答"无此域名"）、private_ip/private_host（策略拒绝）→ 长 TTL
//   - dns_timeout（EAI_AGAIN/ETIMEOUT）→ 只是本机解析慢/被压垮，域名可能活着：实测容器内并发一高
//     57/57 全超时、放宽到 3s/5s 仍 0 条解出（不是超时设小了，是本机 DNS 被拖垮），
//     这类若按 30 天长 TTL 会把可能正常的源按"已死"埋掉，故仍走 weak 短 TTL 复检
//   - dns_error：未知解析错误，同样短 TTL 保守处理
const DNS_BLOCK_LONG = new Set(['dns_no_such_host', 'private_ip', 'private_host'])
function isDnsBlocked(h) {
  const ev = (h && h.evidence) || {}
  return DNS_BLOCK_LONG.has(String(ev.failureReason || ev.blockReason || ''))
}

function health(s, key) { return (s && s._meta && s._meta[key || 'health']) || {} }
function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d }
// 稳定哈希到 [0,1)：同一字符串永远同一值（用于 TTL 抖动，不随调用变化）
function stable01(str) {
  let h = 2166136261
  const s = String(str || '')
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) }
  return ((h >>> 0) % 100000) / 100000
}
// 当天日期键（本地 YYYYMMDD）
function dayKey(ms) { const d = new Date(ms || Date.now()); return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate() }

// 每域每日已领取次数（跨天自动归零）
function claimedToday(s, now, key) {
  const h = health(s, key)
  return h.claimDay === dayKey(now) ? (Number(h.claimCount) || 0) : 0
}

/**
 * 判定一条源此刻是否该测、属于哪一层。
 * @returns {null|'pending'|'retry'|'expiredOk'|'expiredWeak'|'expiredBlocked'|'tombstone'} null=本轮不测
 */
function dueKind(s, cfg, now) {
  now = Number(now) || Date.now()
  const key = (cfg && cfg.healthKey) || 'health'
  const h = health(s, key)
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
  // 手机 PASSED 回填的保护期：期内不自动重测（只保护书源 health，不碰订阅 rssHealth）
  if (key === 'health' && Number(h.protectedUntil) > now) return null

  if (st === 'pending') return 'pending'
  if (SKIP_STATUSES.has(st)) return null
  const checkedAt = Number(h.checkedAt) || 0
  // TTL 抖动：到期日按 sourceUrl 稳定散开，避免全量测活后同一天一起到期挤爆批次。
  // 用 (f-0.5) 居中 → 系数∈[1-jitter/2, 1+jitter/2]，均值仍是原 TTL，不偷偷拉长/缩短复检周期。
  // 同一源每次算出的系数固定，不会来回跳；jitter=0 时与原逻辑完全等价。
  const jitter = num(ttl.ttlJitter, 0)
  const stamp = (days) => {
    if (!(jitter > 0)) return days
    return days * (1 + jitter * (stable01(h.id || (s && s.sourceUrl) || '') - 0.5))
  }
  if (st === 'ok' || st === 'weak' || st === 'blocked') {
    // blocked 复用 weak 的短期 TTL（self-heal 最可能），不新增配置参数
    let ttlKey = st === 'ok' ? 'ok' : 'weak'
    let defDays = st === 'ok' ? DEFAULTS.okTtlDays : DEFAULTS.weakTtlDays
    // DNS 解析失败/私网拒绝的 blocked 不是"反爬可能自愈"，是解析层拿不到结果；
    // 按 3 天轮它只是白打上游，给独立长期 TTL（blockedDnsTtlDays，未配则沿用 weak）。
    if (st === 'blocked' && isDnsBlocked(h)) {
      const dnsDays = num(ttl.blockedDnsTtlDays, 0)
      if (dnsDays > 0) { ttlKey = 'blockedDns'; defDays = dnsDays }
    }
    const days = stamp(ttlOf(ttlKey, defDays))
    if (!checkedAt || now - checkedAt >= days * DAY_MS) {
      if (st === 'ok') return 'expiredOk'
      return st === 'weak' ? 'expiredWeak' : 'expiredBlocked'
    }
    return null
  }
  if (st === 'dead' || st === 'invalid') {
    if (!checkedAt || now - checkedAt >= stamp(ttlOf(st, tombstoneDays)) * DAY_MS) return 'tombstone'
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
  const groups = { pending: [], retry: [], expiredBlocked: [], expiredWeak: [], expiredOk: [], tombstone: [] }
  for (const s of pool || []) {
    const k = dueKind(s, cfg, now)
    if (k) groups[k].push(s)
  }
  const byOld = (a, b) => (Number(health(a, (cfg && cfg.healthKey) || 'health').checkedAt) || 0) - (Number(health(b, (cfg && cfg.healthKey) || 'health').checkedAt) || 0)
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
      const dom = (cfg.domainOf ? cfg.domainOf(s) : facets.siteKey(s)) || '_'
      const usedBatch = domainCount.get(dom) || 0
      const usedDay = dayCount.get(dom) || claimedToday(s, now, (cfg && cfg.healthKey) || 'health')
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
  // 先按比例取 pending + 复检三类，再用剩余名额补齐（避免某类不足时批次不满）。
  // 复检优先级（用户拍板）：weak/blocked（最可能自愈或稍修即用）> ok（防悄悄失效）> dead/invalid（墓碑，低频扫）。
  // pending 未测源仍排最前（同层 checkedAt 升序 = 先进先出），这条不动。
  take(groups.pending, wantPending)
  // 复检三类共享 wantExpired 配额（不是每类各取一份），避免突破复检比例
  let expiredBudget = wantExpired
  for (const k of ['expiredBlocked', 'expiredWeak', 'expiredOk']) {
    if (expiredBudget <= 0) break
    const before = picked.length
    take(groups[k], expiredBudget)
    expiredBudget -= (picked.length - before)
  }
  take(groups.retry, batchSize - picked.length) // 退避到期优先补位
  for (const k of ['expiredBlocked', 'expiredWeak', 'expiredOk']) take(groups[k], batchSize - picked.length)
  take(groups.pending, batchSize - picked.length)
  take(groups.tombstone, batchSize - picked.length) // 墓碑最后、低频扫
  const out = picked.slice(0, batchSize)
  // 批次4：附带选目标统计（挂数组属性，保持返回类型兼容）
  out.picked = out.length
  out.checked = out.length // 契约别名：本轮将被测活的条数
  return out
}

/**
 * 领取标记：把选中项的 nextCheckAt 推到未来（默认 24h），防重复领取。
 * 直接改源对象的 _meta.health，调用方随后 savePool。
 */
function markClaimed(items, now, cooldownMs, healthKey) {
  now = Number(now) || Date.now()
  const cd = Number(cooldownMs) > 0 ? Number(cooldownMs) : 24 * 3600000
  const dk = dayKey(now)
  const key = healthKey || 'health'
  let n = 0
  for (const s of items || []) {
    s._meta = s._meta || {}
    s._meta[key] = s._meta[key] || {}
    const h = s._meta[key]
    h.nextCheckAt = now + cd
    // 每域每日计数：跨天归零，同天累加
    if (h.claimDay !== dk) { h.claimDay = dk; h.claimCount = 1 }
    else h.claimCount = (Number(h.claimCount) || 0) + 1
    n++
  }
  return n
}

module.exports = { dueKind, selectCheckTargets, markClaimed, DEFAULTS, SKIP_STATUSES, dayKey }
