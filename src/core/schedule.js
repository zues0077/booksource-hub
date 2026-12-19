'use strict'
/**
 * 定时调度决策：成功按间隔推进；配额耗尽按 reset；网络失败代理健康则短重试，否则指数退避。
 * 借鉴 lx-hunter crawlSchedule.js，纯函数便于测试。
 * 另含「按到期量自适应间隔」：本轮到期多（选满一批）→ 缩短间隔消化积压；本轮 0 到期 → 拉长间隔降频。
 */

const BACKOFF_MIN = [5, 15, 30, 60]
const RETRY_SOON_MS = 2 * 60 * 1000
const QUOTA_PAD_MS = 60 * 1000

/**
 * 按本轮到期量算下一次间隔（纯函数，便于测试）。
 * 语义：picked 是本轮到期的源数（最多 batchSize，选满=还有积压）；picked=0 表示这轮无事可做。
 *  - picked >= batchSize → 积压，缩到 minHours
 *  - picked == 0 → 空闲，拉长到 maxHours
 *  - 之间 → 按 picked/batchSize 线性在 [min, max] 之间插值（越接近选满越接近 min）
 * 未开启（adaptive 不为真）或无数据时返回基础间隔（原行为）。
 * @param {number} baseHours 基础间隔（rssAuto.intervalHours）
 * @param {{picked?:number, batchSize?:number, adaptive?:boolean, minHours?:number, maxHours?:number}} st
 * @returns {number} 下一次调度间隔（小时，≥1）
 */
function adaptiveIntervalHours(baseHours, st) {
  const base = Math.max(1, Number(baseHours) || 4)
  if (!st || st.adaptive !== true) return base
  const picked = Number(st.picked)
  if (!Number.isFinite(picked)) return base
  const bs = Math.max(1, Number(st.batchSize) || 100)
  const minH = Math.max(1, Number(st.minHours) || Math.min(1, base))
  const maxH = Math.max(minH, Number(st.maxHours) || base * 3)
  if (picked <= 0) return maxH
  if (picked >= bs) return minH
  const t = picked / bs // 0..1，越大越接近 min
  const h = maxH - t * (maxH - minH)
  return Math.max(minH, Math.min(maxH, h))
}

/**
 * @param {object} p {now, intervalHours, lastRun, lastResult, quota, proxyHealthy, adaptive}
 * @returns {{dueAt, kind, reason, delayMin}}
 */
function planNext(p) {
  const now = Number(p.now) || Date.now()
  const hours = Math.max(1, Number(p.intervalHours) || 24)
  const intervalMs = hours * 3600 * 1000
  const lastRun = Number(p.lastRun) || 0
  const lastResult = p.lastResult || null

  if (!lastResult || lastResult.ok) {
    const dueAt = lastRun + intervalMs
    return { dueAt, kind: 'normal', delayMin: Math.max(0, Math.round((dueAt - now) / 60000)), reason: '按间隔推进' }
  }
  if (p.quota && p.quota.ok === false) {
    const mins = Math.max(1, Number(p.quota.resetMin) || 60)
    const dueAt = now + mins * 60000 + QUOTA_PAD_MS
    return { dueAt, kind: 'quota', delayMin: Math.round((dueAt - now) / 60000), reason: '配额耗尽，等重置' }
  }
  if (p.proxyHealthy) {
    return { dueAt: now + RETRY_SOON_MS, kind: 'retry', delayMin: 2, reason: '代理可用，短重试' }
  }
  const attempts = Math.max(1, Number(lastResult.attempts) || 1)
  const mins = BACKOFF_MIN[Math.min(attempts - 1, BACKOFF_MIN.length - 1)]
  return { dueAt: now + mins * 60000, kind: 'backoff', delayMin: mins, reason: `连续失败第 ${attempts} 次，退避 ${mins} 分钟` }
}

function describeNext(plan) {
  if (!plan) return ''
  return plan.kind === 'normal'
    ? (plan.delayMin > 0 ? plan.delayMin + ' 分钟后' : '已到期')
    : `${plan.delayMin} 分钟后（${plan.reason}）`
}

module.exports = { planNext, describeNext, BACKOFF_MIN, adaptiveIntervalHours }
