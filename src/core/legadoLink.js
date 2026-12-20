'use strict'
/**
 * legado 端报错回传 → hub 标注 + 重测 + 发布剔除（闭环的服务层）。
 *
 * 输入归一在 legadoReport.js（纯函数）；这里负责落库与重测调度，由 web.js 路由调用。
 *
 * 流程（applyReport）：
 *   1. normalizeReport(input) → [{ url, reason, raw, source }]；
 *   2. 按 bookSourceUrl 精确匹配池内源（同 URL 多条全部命中，返回下标）；
 *   3. 命中项 applyGovernance({ legadoError: { at, source, reason, raw, status: 当前health.status } })；
 *      同时把 health.nextCheckAt / retryAfterHours / lastFailAt 清零，确保下一轮 autoCheck 立刻复检；
 *   4. 调用方（web 路由）负责保存池子、触发复测（force）、重发布。
 *
 * 只标注不删除、不停用、不拉黑；恢复用 /api/pool/unmark { fields:['legadoError'] }。
 */

const store = require('./store')
const governance = require('./governance')
const legadoReport = require('./legadoReport')
const checkPlan = require('./checkPlan')

/** 把一个 URL 归一成池内匹配用的键（去空白/尾斜杠） */
function urlKey(u) { return String(u == null ? '' : u).trim().replace(/\/+$/, '') }

/**
 * 在池里按归一后的 URL 找匹配项。返回 [{ url, reason, raw, source, index, id, name, prevStatus, matched }]
 * 未命中的也在结果里（matched:false），便于页面提示"× 条未在池中找到"。
 */
function matchPool(pool, entries) {
  const idxByKey = new Map()
  ;(pool || []).forEach((s, i) => {
    const k = urlKey(s && s.bookSourceUrl)
    if (!k) return
    if (!idxByKey.has(k)) idxByKey.set(k, [])
    idxByKey.get(k).push(i)
  })
  return (entries || []).map(e => {
    const idxs = idxByKey.get(urlKey(e.url)) || []
    const first = idxs.length ? pool[idxs[0]] : null
    return {
      url: e.url,
      reason: e.reason || '',
      raw: e.raw || '',
      source: e.source || 'report',
      category: e.category || '',
      signal: e.signal || '',
      matched: idxs.length > 0,
      indexes: idxs,
      id: first ? first.bookSourceUrl : e.url,
      name: first ? (first.bookSourceName || '') : '',
      prevStatus: first ? (((first._meta || {}).health || {}).status || 'pending') : ''
    }
  })
}

/**
 * 应用一次回传：标注命中项，返回结果（不保存池子、不触发测活，由调用方做）。
 * @param {Array} pool 池对象数组（原地修改）
 * @param {any} input  任意回传输入（同 normalizeReport）
 */
function applyReport(pool, input) {
  const entries = legadoReport.normalizeReport(input)
  const rows = matchPool(pool, entries)
  const at = Date.now()
  let marked = 0
  for (const r of rows) {
    if (!r.matched) continue
    for (const idx of r.indexes) {
      const s = pool[idx]
      s._meta = s._meta || {}
      s._meta.health = s._meta.health || { status: 'pending' }
      // 触发下一轮立刻被选中/复检：清退避与领取冷却
      s._meta.health.nextCheckAt = 0
      s._meta.health.retryAfterHours = 0
      s._meta.health.lastFailAt = 0
      // 升级为 legadoError 后去掉低权重可疑标注，避免两条并存
      if (s._meta.manual && s._meta.manual.legadoSuspect) governance.clearGovernance(s, 'legadoSuspect')
      governance.applyGovernance(s, {
        legadoError: {
          at,
          source: r.source,
          reason: r.reason,
          raw: r.raw,
          status: r.prevStatus,
          recheckAt: 0
        }
      })
      marked++
    }
  }
  return {
    at,
    parsed: entries.length,
    matched: rows.filter(r => r.matched).length,
    matchedRows: rows.filter(r => r.matched),
    unmatched: rows.filter(r => !r.matched).map(r => r.url),
    marked
  }
}

/**
 * 手机 legado PASSED 回填：只对「测不了」的源（checkPlan.SKIP_STATUSES 四类）回填 ok，
 * 撤销 legadoError 坏标（恢复发布），并设保护期（期内定时测活跳过、不回退）。
 * 有明确结论的状态（ok/weak/dead/blocked/invalid/pending）一律不动。
 * 不保存池、不触发测活，由调用方做（与 applyReport 同约定）。
 * @param {Array} pool
 * @param {any} input  手机 /getBookSourceCheckStates 原始返回
 * @param {object} opts { protectDays } 保护期天数，默认 7
 */
const PASSED_ELIGIBLE = new Set(checkPlan.SKIP_STATUSES)
function applyPassed(pool, input, opts) {
  const days = Number(opts && opts.protectDays) > 0 ? Number(opts.protectDays) : 7
  const at = Date.now()
  const protectedUntil = at + days * 86400000
  const entries = legadoReport.normalizeReport(input, { statuses: ['PASSED'] })
  const rows = matchPool(pool, entries)
  const out = { at, protectedUntil, parsed: entries.length, matched: 0,
    applied: 0, skipped: 0, cleared: 0, unmatched: [], rows: [] }
  for (const r of rows) {
    if (!r.matched) { out.unmatched.push(r.url); continue }
    out.matched++
    let touched = false
    for (const idx of r.indexes) {
      const s = pool[idx]
      s._meta = s._meta || {}
      const h = s._meta.health || (s._meta.health = { status: 'pending' })
      const st = h.status || 'pending'
      if (!PASSED_ELIGIBLE.has(st)) { out.skipped++; continue } // 有明确结论的不动
      // 回填 ok：保留 health 其余字段，清退避，设保护期
      Object.assign(h, {
        status: 'ok',
        detail: '手机 legado 校验 PASSED，已回填 ok（保护期至 ' + new Date(protectedUntil).toISOString() + '）',
        checkedAt: at,
        protectedUntil,
        nextCheckAt: 0, retryAfterHours: 0, lastFailAt: 0, failCount: 0
      })
      // 撤销坏标 + 低权重可疑标
      if (governance.governance(s).legadoError) {
        governance.clearGovernance(s, 'legadoError')
        out.cleared++
      }
      if (s._meta.manual && s._meta.manual.legadoSuspect) governance.clearGovernance(s, 'legadoSuspect')
      out.applied++
      touched = true
    }
    if (touched) out.rows.push({ url: r.url, name: r.name, prevStatus: r.prevStatus })
  }
  return out
}

/**
 * legado-server /api/sources/hub-check 结果 → 双证据落标（只标注，不删除/不停用/不拉黑）。
 *
 * 规则（hub 侧结论不可单独当坏源证据）：
 *   - 弱信号（parse_query/url_option/js_error/json/other、network 非 DNS 类）：引擎差异，不写任何标注，只计数；
 *   - 强信号（http_4xx/http_5xx/ssrf/network-DNS 失败）：
 *       · hub 自身 health.status ∈ HUB_BAD_STATES（dead/invalid/blocked）→ 写 legadoError（沿用 applyReport 字段 + 清退避）
 *       · hub 自身 ok/weak → 只写低权重 legadoSuspect（不剔除发布、不进 sources-legado-error.json）
 *       · hub 其它状态（pending/需交互/待验等）→ 证据不足，不落标，只计数
 * 返回结构化计数供路由/页面显示，并带 recheckUrls（强信号命中项，供强制复测）+ 供日志的明细。
 */
const HUB_BAD_STATES = new Set(['dead', 'invalid', 'blocked'])

function applyHubCheck(pool, resp) {
  const entries = legadoReport.normalizeHubCheck(resp)
  const rows = matchPool(pool, entries)
  const at = Date.now()
  const out = {
    at,
    checkedAt: (resp && resp.checkedAt) || 0,
    keyword: (resp && resp.keyword) || '',
    total: Array.isArray(resp && resp.results) ? resp.results.length : entries.length,
    failed: entries.length,
    strong: 0,
    weak: 0,
    matched: 0,
    marked: 0,
    suspect: 0,
    ignored: 0
  }

  for (const r of rows) {
    const strong = r.signal === 'strong'
    if (strong) out.strong++
    else out.weak++
    if (!r.matched) continue
    out.matched++
    for (const idx of r.indexes) {
      const s = pool[idx]
      s._meta = s._meta || {}
      s._meta.health = s._meta.health || { status: 'pending' }
      const status = s._meta.health.status || 'pending'
      if (!strong) { out.ignored++; continue } // 弱信号：引擎差异，不落任何标注
      if (HUB_BAD_STATES.has(status)) {
        // 强信号 + hub 自身已是坏状态 → 落 legadoError（清退避，立刻能被复测选中）
        s._meta.health.nextCheckAt = 0
        s._meta.health.retryAfterHours = 0
        s._meta.health.lastFailAt = 0
        if (s._meta.manual && s._meta.manual.legadoSuspect) governance.clearGovernance(s, 'legadoSuspect')
        governance.applyGovernance(s, {
          legadoError: {
            at,
            source: r.source,
            reason: r.reason,
            raw: r.raw,
            status,
            recheckAt: 0
          }
        })
        out.marked++
      } else if (status === 'ok' || status === 'weak') {
        // 强信号但 hub 自身仍 ok/weak → 只写低权重可疑标注（不剔除、不写 legadoError）
        governance.applyGovernance(s, {
          legadoSuspect: { at, source: r.source, category: r.category, reason: r.reason, raw: r.raw }
        })
        out.suspect++
      } else {
        out.ignored++ // pending/需交互/待验等：证据不足
      }
    }
  }
  out.unmatched = rows.filter(r => !r.matched).map(r => r.url)
  out.recheckUrls = rows.filter(r => r.matched && r.signal === 'strong').map(r => r.url)
  out.rows = rows.map(r => ({ url: r.url, category: r.category, signal: r.signal, name: r.name, matched: r.matched, prevStatus: r.prevStatus, reason: r.reason }))
  return out
}

/** 池内当前所有带 legadoError 标注的源（供 GET /api/legado/errors 与页面展示） */
function listMarked(pool) {
  const out = []
  for (const s of (pool || [])) {
    const le = governance.governance(s).legadoError
    if (!le) continue
    const h = (s._meta && s._meta.health) || {}
    out.push({
      url: s.bookSourceUrl,
      name: s.bookSourceName || '',
      health: h.status || 'pending',
      detail: h.detail || '',
      legadoError: le
    })
  }
  return out
}

module.exports = { urlKey, matchPool, applyReport, applyPassed, applyHubCheck, listMarked, HUB_BAD_STATES }
