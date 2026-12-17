'use strict'
/**
 * 定时调度决策：成功按间隔推进；配额耗尽按 reset；网络失败代理健康则短重试，否则指数退避。
 * 借鉴 lx-hunter crawlSchedule.js，纯函数便于测试。
 */

const BACKOFF_MIN = [5, 15, 30, 60]
const RETRY_SOON_MS = 2 * 60 * 1000
const QUOTA_PAD_MS = 60 * 1000

/**
 * @param {object} p {now, intervalHours, lastRun, lastResult, quota, proxyHealthy}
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

module.exports = { planNext, describeNext, BACKOFF_MIN }
