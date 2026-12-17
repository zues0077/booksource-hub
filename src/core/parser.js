'use strict'
/**
 * 解析归一：json/txt/JSONL → 标准 BookSource / RssSource / ReplaceRule。
 * 兼容 legado 官方多种导入形态（见实施方案 §4.3）。
 */

const crypto = require('node:crypto')

/** 取列表：顶层数组 / 常见包装对象 / 单对象 / JSONL */
function parseSourceList(text, kind = 'bookSource') {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim()
  if (!raw) return { items: [], errors: ['空内容'] }

  // JSONL：逐行对象
  if (!raw.startsWith('[') && !raw.startsWith('{')) {
    const items = []
    const errors = []
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try { items.push(JSON.parse(s)) } catch (e) { errors.push('JSONL 行解析失败: ' + s.slice(0, 40)) }
    }
    return { items, errors }
  }

  let data
  try { data = JSON.parse(raw) }
  catch (e) {
    // 整段不是合法 JSON → 回退 JSONL（可能是多行对象，每行独立合法）
    const items = []
    const errors = []
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try { items.push(JSON.parse(s)) } catch (e2) { errors.push('JSONL 行解析失败: ' + s.slice(0, 40)) }
    }
    if (items.length) return { items, errors }
    return { items: [], errors: ['不是合法 JSON: ' + String(e.message).slice(0, 60)] }
  }

  if (Array.isArray(data)) return { items: data, errors: [] }
  if (data && typeof data === 'object') {
    for (const key of ['sources', 'bookSources', 'data', 'list', 'items', 'rules', 'replaceRules', 'rssSources']) {
      if (Array.isArray(data[key])) return { items: data[key], errors: [] }
    }
    // {"sourceUrls":[...]} 清单对象：本阶段只记录，逐个下载留给 collector 后续
    if (Array.isArray(data.sourceUrls)) return { items: [], errors: [], urlList: data.sourceUrls }
    return { items: [data], errors: [] } // 单对象
  }
  return { items: [], errors: ['未知结构'] }
}

/** 去掉 bookSourceUrl 尾部的 ##组名 / #模块 注释（漫画版/听书版保留） */
function normalizeSourceUrl(url) {
  let s = String(url || '').trim()
  const i = s.indexOf('#')
  if (i > 0) {
    const tail = s.slice(i + 1)
    // 保留 special 标记
    if (tail === '漫画版' || tail === '听书版') return s
    s = s.slice(0, i)
  }
  return s.replace(/\/+$/, '')
}

/** 计算规则指纹：剔除排序/开关字段后的内容 sha256（checkContent 语义） */
function ruleFingerprint(src) {
  const clean = Object.assign({}, src)
  for (const k of ['customOrder', 'enabled', 'enabledExplore', 'lastUpdateTime', 'respondTime', 'weight', '_meta']) {
    delete clean[k]
  }
  return crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex')
}

/** 归一一条书源；非法返回 null */
function normalizeBookSource(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const url = normalizeSourceUrl(raw.bookSourceUrl || raw.url || raw.sourceUrl)
  if (!url) return null
  if (raw.sourceUrl && !raw.bookSourceUrl) return null // 有 sourceUrl 无 bookSourceUrl = 订阅源，别当书源

  const out = {
    bookSourceUrl: url,
    bookSourceName: String(raw.bookSourceName || raw.name || '未命名').trim(),
    bookSourceGroup: String(raw.bookSourceGroup || raw.sourceGroup || raw.group || '未分组'),
    bookSourceType: Number(raw.bookSourceType != null ? raw.bookSourceType : 0),
    enabled: raw.enabled !== false && raw.enable !== false,
    searchUrl: raw.searchUrl || '',
    exploreUrl: raw.exploreUrl || '',
    ruleSearch: raw.ruleSearch || null,
    ruleBookInfo: raw.ruleBookInfo || null,
    ruleToc: raw.ruleToc || null,
    ruleContent: raw.ruleContent || null,
    ruleExplore: raw.ruleExplore || null,
    concurrentRate: raw.concurrentRate || '',
    header: raw.header || '',
    jsLib: raw.jsLib || '',
    mainJs: raw.mainJs || '',
    loginUrl: raw.loginUrl || '',
    loginUi: raw.loginUi || '',
    loginCheckJs: raw.loginCheckJs || '',
    lastUpdateTime: Number(raw.lastUpdateTime || 0)
  }
  // 只收文本源；结构合法需有 searchUrl 或 exploreUrl
  if (out.bookSourceType !== 0) return null
  if (!out.searchUrl && !out.exploreUrl) return null

  out._meta = {
    source: upstreamId,
    fetchedAt: Date.now(),
    sha256: ruleFingerprint(raw),
    health: { status: 'pending', checkedAt: 0, latencyMs: 0, detail: '', revision: ruleFingerprint(raw) }
  }
  return out
}

/** 归一 RssSource（主键 sourceUrl） */
function normalizeRssSource(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const url = String(raw.sourceUrl || '').trim()
  if (!url) return null
  const out = {
    sourceUrl: url,
    sourceName: String(raw.sourceName || '未命名订阅').trim(),
    sourceGroup: String(raw.sourceGroup || ''),
    sourceIcon: raw.sourceIcon || '',
    enabled: raw.enabled !== false,
    sortUrl: raw.sortUrl || '',
    ruleArticles: raw.ruleArticles || '',
    ruleTitle: raw.ruleTitle || '',
    rulePubDate: raw.rulePubDate || '',
    ruleLink: raw.ruleLink || '',
    singleUrl: raw.singleUrl || false,
    enableJs: raw.enableJs || false,
    customOrder: Number(raw.customOrder || 0)
  }
  out._meta = { source: upstreamId, fetchedAt: Date.now(), sha256: crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex') }
  return out
}

/** 归一替换规则（主键 pattern） */
function normalizeReplaceRule(raw) {
  if (!raw || typeof raw !== 'object') return null
  const pattern = String(raw.pattern || '')
  if (!pattern) return null
  let isRegex = raw.isRegex !== false
  if (isRegex) {
    try { new RegExp(pattern) } catch (e) { return null }
  }
  return {
    name: String(raw.name || ''),
    group: String(raw.group || raw.groupName || ''),
    pattern,
    replacement: String(raw.replacement || ''),
    isRegex,
    scope: String(raw.scope || ''),
    scopeTitle: raw.scopeTitle === true,
    scopeContent: raw.scopeContent !== false,
    excludeScope: String(raw.excludeScope || ''),
    isEnabled: raw.isEnabled !== false,
    timeoutMillisecond: Number(raw.timeoutMillisecond || 3000),
    order: Number(raw.order || raw.sortOrder || 0)
  }
}

module.exports = {
  parseSourceList, normalizeSourceUrl, ruleFingerprint,
  normalizeBookSource, normalizeRssSource, normalizeReplaceRule
}
