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

module.exports = { urlKey, matchPool, applyReport, listMarked }
