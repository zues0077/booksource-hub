'use strict'
/**
 * 规则求值引擎（务实子集）：JSONPath / CSS / 正则 / 混淆规则识别。
 * 目标不是 100% 复刻 legado 规则引擎，而是覆盖大多数公开书源的搜索结果提取，
 * 明确把「求值不了」标成 uncheckable，绝不把「引擎不支持」误判成「源死了」。
 *
 * legado 规则常见形态：
 *   JSON:  $.data.books / $.books[*] / data.books
 *   CSS:   .book-item@a.href / div.result a@text / a.name@text
 *   XPath: //div[@class='book']/a/@href
 *   正则:  <a href="(.*?)"> / ##regex##
 *   JS:    @js:... / <js>...</js> / {{java.xxx}}
 *   复合:  rule && rule2 || rule3，@ 分隔选择器，## 包正则
 */

// ---------- 取值表达式 ----------
/** 单个 JSONPath 片段：$.data.books / $..name / books[*] */
function jsonPath(obj, expr) {
  if (!expr) return undefined
  let s = String(expr).trim()
  // 剥离 JSONPath 前缀：先识别 $.. 深度查找，再处理 $. / $
  let deep = false
  if (s.startsWith('$..')) { deep = true; s = s.slice(3) }
  else if (s.startsWith('..')) { deep = true; s = s.slice(2) }
  else s = s.replace(/^\$\.?/, '')
  s = s.replace(/\[\*\]/g, '')
  if (!s) return obj

  if (deep) return deepFind(obj, s)

  const parts = s.split(/[.\/]/).filter(Boolean)
  let cur = obj
  for (const p of parts) {
    if (cur == null) return undefined
    // 数组索引或通配符
    if (Array.isArray(cur)) {
      cur = cur.map(x => (x && typeof x === 'object' ? x[p] : undefined)).filter(x => x !== undefined)
    } else if (typeof cur === 'object') {
      cur = cur[p]
    } else return undefined
  }
  return cur
}

function deepFind(obj, key) {
  const out = []
  function walk(o) {
    if (o == null || typeof o !== 'object') return
    if (Array.isArray(o)) { for (const x of o) walk(x); return }
    if (Object.prototype.hasOwnProperty.call(o, key)) out.push(o[key])
    for (const k of Object.keys(o)) walk(o[k])
  }
  walk(obj)
  return out.length === 1 ? out[0] : out
}

/** CSS 极简选择器：.class / tag / #id / a[attr] —— 用正则从 HTML 里粗提取 */
function cssSelect(html, expr) {
  // 形如 ".book-name@text" / "a@href" / "div.item h3@text"
  const at = expr.lastIndexOf('@')
  let selector = expr, attr = 'text'
  if (at > 0) { selector = expr.slice(0, at).trim(); attr = expr.slice(at + 1).trim() }
  const out = []

  if (attr === 'text' || attr === 'textNodes' || attr === 'texts') {
    // 抓标签/类内部文本
    let re
    if (selector.startsWith('.')) re = new RegExp('<[^>]+class=["\'][^"\']*\\b' + escapeRe(selector.slice(1)) + '\\b[^"\']*["\'][^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    else if (selector.startsWith('#')) re = new RegExp('<[^>]+id=["\']' + escapeRe(selector.slice(1)) + '["\'][^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    else re = new RegExp('<' + escapeRe(selector) + '\\b[^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    let m
    while ((m = re.exec(html)) !== null) out.push(stripTags(m[1]).trim())
  } else {
    // 抓属性值（href/src 等）
    const re = new RegExp('<[^>]+' + escapeRe(attr) + '=["\']([^"\']+)["\'][^>]*>', 'gi')
    let m
    while ((m = re.exec(html)) !== null) out.push(m[1])
  }
  return out.length === 1 ? out[0] : out
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') }

function isJson(text) {
  const s = String(text || '').trim()
  return s.startsWith('{') || s.startsWith('[')
}

/** 对一段响应套用一个规则表达式，返回值（可能是数组） */
function evalOne(text, expr, opts = {}) {
  if (!expr) return undefined
  const e = String(expr).trim()
  if (isUnsupported(e)) return { __unsupported: e }

  if (isJson(text)) {
    let obj
    try { obj = JSON.parse(text) } catch (e2) { return undefined }
    const v = jsonPath(obj, e)
    if (v !== undefined) return v
    // JSON 里也可能用 @ 取属性
    const at = e.lastIndexOf('@')
    if (at > 0) return jsonPath(obj, e.slice(0, at))
    return undefined
  }
  // HTML：CSS / 正则
  if (e.startsWith('##') && e.endsWith('##')) {
    const body = e.slice(2, -2)
    try {
      const re = new RegExp(body, 'g')
      const out = []
      let m
      while ((m = re.exec(text)) !== null) out.push(m[1] != null ? m[1] : m[0])
      return out.length === 1 ? out[0] : out
    } catch (err) { return undefined }
  }
  return cssSelect(text, e)
}

/**
 * 搜索地址是否「主体整体靠 JS 生成」（纯 JS 源）——即去掉 {{key}}/{{page}}、空白后，
 * 仍是 JS 表达式，或以 @js:/<js 开头。仅某字段含 JS、主体是普通 URL 的不算。
 * 依据：方案 Top1「只有 searchUrl 主体整体靠 JS 生成才 unsupported」。
 * 注意：普通 URL 查询串里带 java./webView:true 等字样不算主体 JS（以协议头判定为准）。
 */
function isPureJsSearchUrl(expr) {
  let s = String(expr == null ? '' : expr).trim()
  if (!s) return false
  if (/^@js:/i.test(s) || /^<js[\s>]/i.test(s)) return true
  // 主体是 Java/eval/$.ajax 调用 → 纯 JS（即便内部字符串含 //，不能当普通 URL）
  if (/^(?:java\.|java\s*[\(\[])|\beval\s*\(|^\$\.(?:ajax|get|post)\b/i.test(s)) return true
  // 普通 URL（含 //、协议头、@js 出现在 query/字段里）一律不算主体 JS
  if (/^https?:\/\//i.test(s) || /\/\//.test(s)) return false
  // 去掉 {{key}}/{{page}} 渲染占位后仍剩 JS 表达式主体
  s = s.replace(/\{\{\s*(?:key|page)\s*\}\}/gi, '').trim()
  if (!s) return false
  if (/\bjava\.(?:ajax|get|post|getCookie|startBrowser)|\beval\s*\(/i.test(s)) return true
  return false
}

/**
 * 是否含 legado 高级语法（需要 JS 引擎，本求值器不支持）。
 * 通用判定：规则任意片段含 JS 关键字即为 true（供 evalOne/applyRule 使用，语义不变）。
 * searchUrl 的「整体纯 JS」判定请用 isPureJsSearchUrl，别把「某字段含 JS 的普通 URL」误判为纯 JS。
 */
function isUnsupported(expr) {
  const e = String(expr || '')
  return /@js:|<js|java\.|\{\{java|webView|eval\s*\(/.test(e)
}

/** 复合规则：&& 取两者组合（简化为都求值后合并），|| 取第一个非空，否则整体当一个表达式 */
function applyRule(text, expr, opts = {}) {
  if (!expr) return undefined
  const s = String(expr)
  if (s.includes('||')) {
    for (const part of s.split('||')) {
      const v = evalOne(text, part, opts)
      if (v && !(v && v.__unsupported)) return v
    }
    return undefined
  }
  if (s.includes('&&')) {
    const vals = s.split('&&').map(p => evalOne(text, p, opts))
    if (vals.some(v => v && v.__unsupported)) return { __unsupported: s }
    // 简化：返回每个片段结果的笛卡尔拼装（多数用于字段拼接，这里取首个非空）
    return vals.find(v => v !== undefined && v !== '')
  }
  return evalOne(text, s, opts)
}

/**
 * 从搜索响应里提取书单
 * @returns {{items:[{name,bookUrl,intro,...}], unsupported:boolean}}
 */
function extractBookList(text, ruleSearch) {
  const rr = typeof ruleSearch === 'string' ? safeParseObj(ruleSearch) : (ruleSearch || {})
  let listRaw = applyRule(text, rr.bookList || rr.bookListCss || rr.bookListXPath)
  if (!listRaw || listRaw.__unsupported) return { items: [], unsupported: !!(listRaw && listRaw.__unsupported) }

  let rows = Array.isArray(listRaw) ? listRaw : [listRaw]
  // 如果 listRaw 是对象数组，直接当行；如果是 URL 数组，则每项当 bookUrl
  const items = []
  for (const row of rows) {
    let name, bookUrl, intro, author
    if (typeof row === 'string') {
      bookUrl = row
      name = ''
    } else if (row && typeof row === 'object') {
      name = pick(row, applyRuleObj(text, rr.name, row))
      bookUrl = pick(row, applyRuleObj(text, rr.bookUrl, row))
      intro = pick(row, applyRuleObj(text, rr.intro, row))
      author = pick(row, applyRuleObj(text, rr.author, row))
    }
    if (name || bookUrl) items.push({ name: String(name || ''), bookUrl: String(bookUrl || ''), intro: String(intro || ''), author: String(author || '') })
  }
  return { items, unsupported: false }
}

function safeParseObj(s) { try { return JSON.parse(s) } catch (e) { return {} } }
function applyRuleObj(text, expr, row) {
  if (!expr) return undefined
  const e = String(expr)
  const r = (row && typeof row === 'object') ? row : {}
  // 规则相对行取值：{{$.title}} / {{@@title@text}} / $.title / @title / 纯字段名
  let m = e.match(/\{\{\$?\.?([^}]+)\}\}/)
  if (m) {
    const key = m[1].trim()
    // 先当行属性名取（如 {{$.title}} → row.title）
    const direct = r[key]
    if (direct !== undefined && direct !== null) return direct
    // 取不到时：把 {{...}} 内的整段当选择器/正则求值（如 {{@@.view@span@text}}、{{@@title@text}}）
    // 去掉 legado 变量前缀 @ 后交给 evalOne；这样 CSS/正则选择式可正确求值而非取空。
    const inner = key.replace(/^@+/, '')
    const viaText = evalOne(text, inner)
    if (viaText !== undefined && viaText !== null && !(viaText && viaText.__unsupported)) return viaText
    return ''
  }
  if (e.startsWith('$.') || e.startsWith('$..')) return jsonPath(r, e)
  if (e.startsWith('@')) {
    const v = r[e.slice(1)]
    if (v !== undefined) return v
    return evalOne(text, e.replace(/^@+/, ''))
  }
  if (/^[A-Za-z_][\w]*$/.test(e)) return r[e]
  return applyRule(text, e)
}
function pick(row, v) {
  if (v && v.__unsupported) return ''
  return Array.isArray(v) ? v[0] : v
}

/** 构造搜索请求（渲染 {{key}}/{{page}}，处理 POST/header/charset，相对路径拼基准） */
function buildSearchRequest(source, keyword, page = 1) {
  let s = String(source.searchUrl || '').trim()
  // 只有 searchUrl 主体整体靠 JS 生成才算纯 JS 请求；普通 URL 里某字段含 JS 照常发请求
  const isJs = isPureJsSearchUrl(s)
  s = s.replace(/\{\{key\}\}/gi, encodeURIComponent(keyword))
      .replace(/\{\{page\}\}/gi, String(page))

  // URL 选项串：对齐 Legado AnalyzeUrl.paramPattern = \s*,\s*(?=\{)，即逗号后紧跟 { 才算选项分隔。
  // 兼容本引擎原有的 ",POST" 简写。必须在拼基准 URL 之前剥离，否则会把 {…} 一起拼进路径。
  let method = 'GET', body = undefined
  let comma = -1
  const optMatch = s.match(/,\s*(?=\{)/)
  if (optMatch) comma = optMatch.index
  else {
    // 旧写法 "url,POST"（无大括号）：仅当逗号后整段是 POST 才当选项
    const c2 = s.indexOf(',')
    if (c2 > 0 && /^\s*POST\s*$/i.test(s.slice(c2 + 1))) comma = c2
  }
  if (comma > 0) {
    const options = s.slice(comma + 1)
    if (/POST/i.test(options)) {
      method = 'POST'
      body = `key=${encodeURIComponent(keyword)}&page=${page}`
    }
    s = s.slice(0, comma).trim()
  }

  // 相对路径拼基准（Legado NetworkUtils.getAbsoluteURL: new URL(relative, base)）：
  //  '/s.php' → 根路径；'s.php' → 相对 bookSourceUrl 所在目录；bookSourceUrl 带路径时以其目录为基准。
  // 纯 JS 源不拼；拼不出来留给 checker.js 的 no_url 兜底判定。
  if (!isJs && s && !/^https?:\/\//i.test(s)) {
    const base = String((source && source.bookSourceUrl) || '').split(',')[0].trim()
    if (/^https?:\/\//i.test(base)) {
      try { s = new URL(s, base).href } catch (e) { /* 保留原值，由 checker 判 no_url */ }
    }
  }

  let headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Mobile Safari/537.36' }
  if (source.header) {
    try {
      const h = JSON.parse(source.header)
      if (h && typeof h === 'object' && !h.__unsupported) headers = Object.assign(headers, h)
    } catch (e) { /* header 是 @js: 时忽略 */ }
  }
  return { url: s, method, body, headers, isJs, charset: '', page }
}

module.exports = {
  jsonPath, cssSelect, evalOne, applyRule, extractBookList,
  buildSearchRequest, isUnsupported, isPureJsSearchUrl, isJson, stripTags, deepFind,
  pickValue: applyRuleObj
}
