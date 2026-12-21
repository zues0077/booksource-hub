'use strict'
/**
 * 去重：L1 主键 bookSourceUrl → L2 域名变体+规则指纹 → L3 同内容变体。
 * 保留策略（抄 Co1dN1ght）：enabled > 注释全 > 分组多 > lastUpdateTime 新。
 */

const parser = require('./parser')
const governance = require('./governance')
const facets = require('./facets')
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

/** 判空：'' / {} / [] / null / undefined 都视为空规则 */
function isEmptyRule(v) {
  if (v === undefined || v === null || v === '') return true
  if (Array.isArray(v)) return v.length === 0
  if (typeof v === 'object') return Object.keys(v).length === 0
  return false
}

/** 单个规则字段归一化（用于"归一化后是否一致"与灰区差异归因） */
function normalizeField(key, v) {
  if (isEmptyRule(v)) return '__EMPTY__'
  if (typeof v !== 'string') v = JSON.stringify(v)
  let s = String(v).trim()
  // header / cookie：JSON 键排序、去空白；UA 值保留（真实端差异要能区分）
  if ((key === 'header' || key === 'cookie') && /^\{|\[/.test(s)) {
    try {
      const o = JSON.parse(s)
      const sort = x => Array.isArray(x) ? x.map(sort)
        : (x && typeof x === 'object') ? Object.keys(x).sort().reduce((a, k) => (a[k] = sort(x[k]), a), {}) : x
      return 'JSON:' + JSON.stringify(sort(o))
    } catch (e) { /* 非 JSON，按字符串比 */ }
  }
  // URL 入口：相对 vs 绝对归一（协议/www/开头斜杠抹平，路径保留）
  if (key === 'searchUrl' || key === 'exploreUrl') {
    const head = s.split(',')[0] // 只比入口模板，忽略后面的 option JSON
    return head.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/^\//, '')
      + (s.includes(',') ? ',' + s.slice(s.indexOf(',') + 1).trim() : '')
  }
  // JS 混淆变量名归一（_0x2844 / _0x59bd 视为同一逻辑）
  if (/^(jsLib|javaScript|ruleContent|ruleSearch|ruleBookInfo|ruleToc|ruleExplore)$/.test(key)) {
    s = s.replace(/_0x[0-9a-fA-F]{2,}/g, '_0xVAR_')
  }
  return s
}

/** 增强指纹：归一化后完全一致 → 可安全合并 */
function enhancedFingerprint(s) {
  const RULE_KEYS = ['bookSourceType', 'searchUrl', 'exploreUrl', 'ruleSearch', 'ruleBookInfo',
    'ruleToc', 'ruleContent', 'ruleExplore', 'header', 'cookie', 'userAgent', 'javaScript', 'jsLib']
  const parts = []
  let anyContent = false
  for (const k of RULE_KEYS) {
    if (s[k] === undefined) continue
    const norm = normalizeField(k, s[k])
    if (norm !== '__EMPTY__') anyContent = true
    parts.push(k + '=' + norm)
  }
  if (!anyContent) return '' // 全空规则不参与合并（避免空壳源互吞）
  return crypto.createHash('sha256').update(parts.join('\n')).digest('hex')
}

/** 两条源的差异字段列表（已归一化） */
function diffFields(a, b) {
  const RULE_KEYS = ['bookSourceType', 'searchUrl', 'exploreUrl', 'ruleSearch', 'ruleBookInfo',
    'ruleToc', 'ruleContent', 'ruleExplore', 'header', 'cookie', 'userAgent', 'javaScript', 'jsLib']
  const diff = []
  for (const k of RULE_KEYS) {
    if (normalizeField(k, a[k]) !== normalizeField(k, b[k])) diff.push(k)
  }
  return diff
}

/** 良性差异字段：仅这些字段不同 → 灰区（可能是有意保留的端/入口/环境差异） */
const BENIGN_DIFF = new Set(['header', 'cookie', 'userAgent', 'searchUrl', 'exploreUrl'])
/** 硬否决字段：任一不同 → 明确不同源，不进灰区 */
const VETO_DIFF = new Set(['bookSourceType', 'ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent', 'javaScript', 'jsLib', 'ruleExplore'])

function normalizeHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, '') }
  catch (e) { return '' }
}

/** 计算「注释完整度」分：分组里#注释越多越高（Co1dN1ght 口径的近似） */
function annotationScore(src) {
  const group = String(src.bookSourceGroup || '')
  return (group.match(/#/g) || []).length
}

/**
 * 健康态优先级：已测活池子去重必须看 health，避免"留坏删好"（如保留 weak 删了 ok、保留 dead 删了 pending）。
 * ok > weak > needs_interaction > blocked > pending(无health) > invalid/dead/js_error。
 * 明确测死(dead/invalid/js_error)排最低；pending 未测排其上（至少有机会）；only rank 不同才据此决定。
 */
const HEALTH_RANK = {
  ok: 5, weak: 4, needs_interaction: 3, blocked: 2,
  pending: 1, invalid: 0, dead: 0, js_error: 0
}
function healthRank(s) {
  const st = (s && s._meta && s._meta.health && s._meta.health.status) || 'pending'
  return HEALTH_RANK[st] != null ? HEALTH_RANK[st] : 1 // 未知状态按 pending 处理
}

/** 比较新旧，返回更该保留的一方 */
function better(a, b) {
  if (!a) return b
  if (!b) return a
  // 1) 启用优先
  if (a.enabled !== b.enabled) return a.enabled ? a : b
  // 2) 健康态优先（rank 高者保留；相同才继续看注释等维度）
  const ha = healthRank(a), hb = healthRank(b)
  if (ha !== hb) return ha > hb ? a : b
  // 3) 注释完整
  const aa = annotationScore(a), ba = annotationScore(b)
  if (aa !== ba) return aa > ba ? a : b
  // 4) 分组多
  const ag = String(a.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  const bg = String(b.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  if (ag !== bg) return ag > bg ? a : b
  // 5) 更新时间新
  if ((a.lastUpdateTime || 0) !== (b.lastUpdateTime || 0)) return (a.lastUpdateTime || 0) > (b.lastUpdateTime || 0) ? a : b
  return a
}

/**
 * 去重主入口
 * @param {Array} list 待入库书源（已 normalize）
 * @param {Array} existing 现有池
 * @returns {{kept:Array, duplicates:Array}}
 */
/**
 * 判重层 URL 归一：先走 parser.normalizeSourceUrl（去 #注释+尾斜杠，保留 #漫画版/#听书版 特例），
 * 再去主机头的 www.（大小写不敏感，只去 ^(https?://)www. 不动路径里的 www）。
 * 注意：仅用于判重/合并 key，绝不写回 bookSourceUrl——parser.normalizeSourceUrl 保持原样。
 */
function dedupeKey(url) {
  const s = parser.normalizeSourceUrl(url)
  return String(s || '').replace(/^(https?:\/\/)www\./i, '$1')
}

/**
 * 去重/合并归一键：归一化 URL + 内容类型。同 URL 但文本/漫画/听书是不同源，不能互相吞掉。
 * 导出供 web.js mergeCollected 复用，避免两处口径漂移。
 */
function sourceKey(s) {
  return dedupeKey((s && s.bookSourceUrl) || '') + '\u0000' + facets.inferFacets(s).contentKind
}

function dedupeSources(list, existing = []) {
  // 去重 key = 归一化URL + 内容类型（统一走导出的 sourceKey，口径单一）
  const keyOf = sourceKey
  const byUrl = new Map()
  for (const s of existing) byUrl.set(keyOf(s), s)
  const duplicates = []
  const keptMap = new Map()

  for (const s of list) {
    const key = keyOf(s)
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
  const claimed = new Set() // 已归组的条目索引（用索引而非 URL：同 URL 多条要分别跟踪）

  // 轮 1：URL 精确（去尾注释后比较）—— 但内容类型不同的不算重复
  const byUrl = new Map()
  list.forEach((s, i) => {
    const k = dedupeKey(s.bookSourceUrl || '')
    if (!k) return
    if (!byUrl.has(k)) byUrl.set(k, [])
    byUrl.get(k).push(i)
  })
  for (const [key, idxs0] of byUrl) {
    // 按内容类型拆开：同 URL 不同 contentKind 是不同源，绝不合并
    const byKind = new Map()
    for (const i of idxs0) {
      const s = list[i]
      const ck = facets.inferFacets(s).contentKind
      if (!byKind.has(ck)) byKind.set(ck, [])
      byKind.get(ck).push(i)
    }
    for (const idxs of byKind.values()) {
      if (idxs.length < 2) continue
      idxs.forEach(i => claimed.add(i))
      groups.push(makeGroup(key, 'url', idxs, list))
    }
  }

  // 轮 2：两种指纹分别建组，任一一致即安全合并（严格指纹 或 增强归一化指纹）
  // 顺序：先严格、后增强；用 claimed/used 按索引保证一条只进一组。
  const used = new Set()
  const fpPasses = [
    fp => ruleContentFingerprint(fp),
    fp => enhancedFingerprint(fp)
  ]
  for (const fpFn of fpPasses) {
    const byFp = new Map()
    list.forEach((s, i) => {
      if (claimed.has(i) || used.has(i)) return
      if (!s.bookSourceUrl) return
      const fp = fpFn(s)
      if (!fp) return
      if (!byFp.has(fp)) byFp.set(fp, [])
      byFp.get(fp).push(i)
    })
    for (const [key, idxs] of byFp) {
      if (idxs.length < 2) continue
      const fresh = idxs.filter(i => !used.has(i))
      if (fresh.length < 2) continue
      fresh.forEach(i => { used.add(i); claimed.add(i) })
      groups.push(makeGroup(key, 'fingerprint', fresh, list))
    }
  }

  // 轮 3（新增）：同域多源灰区——归一化后"接近但不一致"，只打标不删。
  // 只对通过安全合并后、仍同站且未归组的源做两两比对。
  const grayGroups = []
  const grayClaimed = new Set() // 用条目索引
  const bySite = new Map()
  list.forEach((s, i) => {
    if (claimed.has(i)) return
    const sk = facets.siteKey(s)
    if (!sk) return
    if (!bySite.has(sk)) bySite.set(sk, [])
    bySite.get(sk).push(i)
  })
  for (const [site, idxs] of bySite) {
    if (idxs.length < 2) continue
    for (let x = 0; x < idxs.length; x++) {
      for (let y = x + 1; y < idxs.length; y++) {
        const ia = idxs[x], ib = idxs[y]
        if (grayClaimed.has(ia) || grayClaimed.has(ib)) continue
        const a = list[ia], b = list[ib]
        const diff = diffFields(a, b)
        if (!diff.length) continue // 无差异：本应在轮2合并（可能被 used 挡掉），跳过
        const hasVeto = diff.some(f => VETO_DIFF.has(f))
        const allBenign = diff.every(f => BENIGN_DIFF.has(f) || isEmptyRule(a[f]) || isEmptyRule(b[f]))
        if (hasVeto) continue // 核心规则实质不同 → 明确不同源，保留
        if (!allBenign) continue // 混合差异，保守跳过
        // 内容形态不同也不进灰区（硬否决）
        if (facets.inferFacets(a).contentKind !== facets.inferFacets(b).contentKind) continue
        grayClaimed.add(ia); grayClaimed.add(ib)
        grayGroups.push({
          site,
          a: a.bookSourceUrl, b: b.bookSourceUrl,
          aName: a.bookSourceName || '', bName: b.bookSourceName || '',
          diff, reason: grayReason(diff)
        })
      }
    }
  }

  const keepIds = [], removeIds = [], removeRefs = [], mergeMeta = {}
  for (const g of groups) {
    keepIds.push(g.keep)
    g.remove.forEach((id, k) => {
      removeIds.push(id)
      removeRefs.push({ url: id, index: g.removeIdx[k], keep: g.keep, type: g.type })
      mergeMeta[id] = { keep: g.keep, type: g.type, key: g.key }
    })
  }
  return {
    groups, keepIds, removeIds, removeRefs, mergeMeta, grayGroups,
    summary: {
      groups: groups.length, removable: removeIds.length,
      byUrl: groups.filter(g => g.type === 'url').length,
      byFingerprint: groups.filter(g => g.type === 'fingerprint').length,
      grayGroups: grayGroups.length
    }
  }
}

/** 灰区差异原因（大白话） */
function grayReason(diff) {
  const parts = []
  if (diff.some(f => f === 'header' || f === 'cookie' || f === 'userAgent')) parts.push('仅请求头/UA不同（可能是手机/电脑端）')
  if (diff.some(f => f === 'searchUrl' || f === 'exploreUrl')) parts.push('入口地址写法不同（相对/绝对）')
  const ruleDiffs = diff.filter(f => /^rule/.test(f) && (f === 'ruleSearch' || f === 'ruleBookInfo' || f === 'ruleToc' || f === 'ruleContent'))
  if (ruleDiffs.length) parts.push('空规则写法不同（"" vs {}）')
  return parts.join('；') || '来源写法略有差异'
}

/** 构造一个去重组：better 选保留，收集人工标注待合并。idxs 为原 list 下标，用于精确删除 */
function makeGroup(key, type, idxs, list) {
  const items = idxs.map(i => list[i])
  let keepIdx = idxs[0]
  for (const i of idxs.slice(1)) if (better(list[keepIdx], list[i]) === list[i]) keepIdx = i
  const keep = list[keepIdx]
  const removeIdx = idxs.filter(i => i !== keepIdx)
  const remove = removeIdx.map(i => list[i].bookSourceUrl)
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
    key, type, keep: keep.bookSourceUrl, keepIdx, keepName: keep.bookSourceName || '',
    remove, removeIdx, names: items.map(s => s.bookSourceName || s.bookSourceUrl), inherit,
    reason: type === 'url' ? 'URL 完全相同' : '规则内容指纹完全相同'
  }
}

module.exports = { dedupeSources, sourceKey, domainVariants, better, normalizeHost, autoDedupe, enhancedFingerprint, diffFields }
