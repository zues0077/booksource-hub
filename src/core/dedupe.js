'use strict'
/**
 * 去重：L1 主键 bookSourceUrl → L2 域名变体+规则指纹 → L3 同内容变体。
 * 保留策略（抄 Co1dN1ght）：enabled > 注释全 > 分组多 > lastUpdateTime 新。
 */

const parser = require('./parser')
const governance = require('./governance')
const crypto = require('node:crypto')

/**
 * 规则内容指纹：剔除身份字段（URL/名称/分组）与易变字段（时间/开关/权重/健康），
 * 只保留"这套规则怎么抓书"的实质内容。用于识别"不同 URL 但同一套规则"的真重复。
 */
function ruleContentFingerprint(s) {
  const RULE_KEYS = ['bookSourceType', 'searchUrl', 'exploreUrl', 'ruleSearch', 'ruleBookInfo',
    'ruleToc', 'ruleContent', 'ruleExplore', 'header', 'cookie', 'userAgent', 'javaScript', 'jsLib']
  const obj = {}
  for (const k of RULE_KEYS) if (s[k] !== undefined && s[k] !== '' ) obj[k] = s[k]
  const keys = Object.keys(obj)
  if (!keys.length) return ''
  keys.sort()
  const parts = keys.map(k => JSON.stringify(k) + ':' + JSON.stringify(obj[k]))
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex')
}

function normalizeHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, '') }
  catch (e) { return '' }
}

/** 计算「注释完整度」分：分组里#注释越多越高（Co1dN1ght 口径的近似） */
function annotationScore(src) {
  const group = String(src.bookSourceGroup || '')
  return (group.match(/#/g) || []).length
}

/** 比较新旧，返回更该保留的一方 */
function better(a, b) {
  if (!a) return b
  if (!b) return a
  // 1) 启用优先
  if (a.enabled !== b.enabled) return a.enabled ? a : b
  // 2) 注释完整
  const aa = annotationScore(a), ba = annotationScore(b)
  if (aa !== ba) return aa > ba ? a : b
  // 3) 分组多
  const ag = String(a.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  const bg = String(b.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  if (ag !== bg) return ag > bg ? a : b
  // 4) 更新时间新
  if ((a.lastUpdateTime || 0) !== (b.lastUpdateTime || 0)) return (a.lastUpdateTime || 0) > (b.lastUpdateTime || 0) ? a : b
  return a
}

/**
 * 去重主入口
 * @param {Array} list 待入库书源（已 normalize）
 * @param {Array} existing 现有池
 * @returns {{kept:Array, duplicates:Array}}
 */
function dedupeSources(list, existing = []) {
  const byUrl = new Map()
  for (const s of existing) byUrl.set(s.bookSourceUrl, s)
  const duplicates = []
  const keptMap = new Map()

  for (const s of list) {
    const key = s.bookSourceUrl
    // L1 主键
    if (keptMap.has(key)) {
      const keep = better(keptMap.get(key), s)
      duplicates.push({ id: key, reason: 'same-url', keptId: keep.bookSourceUrl })
      keptMap.set(key, keep)
      continue
    }
    // 与现有池同 url
    const prev = byUrl.get(key)
    if (prev) {
      const keep = better(prev, s)
      duplicates.push({ id: key, reason: 'same-url-existing', keptId: keep.bookSourceUrl })
      keptMap.set(key, keep)
      continue
    }
    keptMap.set(key, s)
  }
  return { kept: Array.from(keptMap.values()), duplicates }
}

/**
 * 域名变体检测（报告用，不自动删——避免误伤同域不同书源）
 * 返回 [{host, urls:[]}]，仅供人工/管理台复核
 */
function domainVariants(sources) {
  const byHost = new Map()
  for (const s of sources) {
    const h = normalizeHost(s.bookSourceUrl)
    if (!h) continue
    if (!byHost.has(h)) byHost.set(h, [])
    byHost.get(h).push(s.bookSourceUrl)
  }
  return Array.from(byHost.entries())
    .filter(([, urls]) => urls.length > 1)
    .map(([host, urls]) => ({ host, urls }))
}

/**
 * 自动去重：按「URL 精确」与「规则指纹完全一致」两轮分组，每组用 better 保留一条，其余进移除列表。
 * 只用严格判据（内容/规则完全一致），不按域名合并，避免误删同域不同规则源。
 * @param {Array} sources 池子里的书源
 * @returns {{groups, keepIds, removeIds, mergeMeta, summary}}
 */
function autoDedupe(sources) {
  const list = Array.isArray(sources) ? sources : []
  const groups = []
  const claimed = new Set() // 已归组的 id（避免同一条被两轮重复归类）

  // 轮 1：URL 精确（去尾注释后比较）
  const byUrl = new Map()
  list.forEach(s => {
    const k = parser.normalizeSourceUrl(s.bookSourceUrl || '')
    if (!k) return
    if (!byUrl.has(k)) byUrl.set(k, [])
    byUrl.get(k).push(s)
  })
  for (const [key, items] of byUrl) {
    if (items.length < 2) continue
    items.forEach(s => claimed.add(s.bookSourceUrl))
    groups.push(makeGroup(key, 'url', items))
  }

  // 轮 2：规则内容指纹完全一致（剔除 URL/名称/时间等身份字段，只比规则内容）
  const byFp = new Map()
  list.forEach(s => {
    if (claimed.has(s.bookSourceUrl)) return
    if (!s.bookSourceUrl) return
    const fp = ruleContentFingerprint(s)
    if (!fp) return
    if (!byFp.has(fp)) byFp.set(fp, [])
    byFp.get(fp).push(s)
  })
  for (const [key, items] of byFp) {
    if (items.length < 2) continue
    items.forEach(s => claimed.add(s.bookSourceUrl))
    groups.push(makeGroup(key, 'fingerprint', items))
  }

  const keepIds = [], removeIds = [], mergeMeta = {}
  for (const g of groups) {
    keepIds.push(g.keep)
    for (const id of g.remove) {
      removeIds.push(id)
      mergeMeta[id] = { keep: g.keep, type: g.type, key: g.key }
    }
  }
  return {
    groups, keepIds, removeIds, mergeMeta,
    summary: { groups: groups.length, removable: removeIds.length, byUrl: groups.filter(g => g.type === 'url').length, byFingerprint: groups.filter(g => g.type === 'fingerprint').length }
  }
}

/** 构造一个去重组：better 选保留，收集人工标注待合并 */
function makeGroup(key, type, items) {
  let keep = items[0]
  for (const it of items.slice(1)) if (better(keep, it) === it) keep = it
  const remove = items.filter(s => s !== keep).map(s => s.bookSourceUrl)
  // 收集被删项里有、保留项没有的人工标注（approved / 分类 / note / quality）
  const km = (keep._meta && keep._meta.manual) || {}
  const inherit = {}
  if (!km.approved && items.some(s => s._meta && s._meta.manual && s._meta.manual.approved)) inherit.approved = true
  if (!km.note) {
    const note = items.map(s => s._meta && s._meta.manual && s._meta.manual.note).find(Boolean)
    if (note) inherit.note = note
  }
  if (!km.mediaType) {
    const mt = items.map(s => s._meta && s._meta.manual && s._meta.manual.mediaType).find(Boolean)
    if (mt) inherit.mediaType = mt
  }
  if (!km.tags || !km.tags.length) {
    const tags = items.map(s => s._meta && s._meta.manual && s._meta.manual.tags).find(t => Array.isArray(t) && t.length)
    if (tags) inherit.tags = tags
  }
  if (!km.quality || km.quality === 'normal') {
    const q = items.map(s => s._meta && s._meta.manual && s._meta.manual.quality).find(x => x && x !== 'normal')
    if (q) inherit.quality = q
  }
  return {
    key, type, keep: keep.bookSourceUrl, keepName: keep.bookSourceName || '', remove,
    names: items.map(s => s.bookSourceName || s.bookSourceUrl), inherit,
    reason: type === 'url' ? 'URL 完全相同' : '规则内容指纹完全相同'
  }
}

module.exports = { dedupeSources, domainVariants, better, normalizeHost, autoDedupe }
