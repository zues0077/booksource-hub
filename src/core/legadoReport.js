'use strict'
/**
 * legado 端报错回传的输入归一（纯函数，便于单测）。
 *
 * legado 没有"报错上报"接口；用户从手机 legado 本地 Web 服务（默认 1122 端口）
 * 的 /getBookSources 拿到的 JSON、或"校验书源"写下的失效分组/注释、或手写 URL 清单，
 * 都可能被贴进 hub。本模块把这些形态统一归一为 [{ url, reason, raw, source }]。
 *
 * 归一规则（顺序）：
 *   1. 数组/对象已经是"书源实体"（有 bookSourceUrl）→ 直接取，并识别 legado 校验失效信号；
 *   2. hub-check 响应 { results:[...] }（legado-server /api/sources/hub-check）→ 只收 FAILED 条目；
 *   3. 官方新版 LegadoTeam /getBookSourceCheckStates 响应 { states:[...] }（或 state 数组）→ 只收 FAILED，reason 取 detail，PASSED/UNCHECKABLE 忽略；
 *   4. URL 清单（每行一个，允许带 http(s):// 前缀、尾部注释）；
 *   5. 任意文本：用正则抠出所有 http(s) URL 及其后面一行的行尾说明。
 * 去重（同 URL 只留一条，保留第一条的 reason/raw），保持出现顺序。
 *
 * 双证据（见 hubCheckStrength）：legado FAILED 不能直接当坏源。引擎差异类（parse_query/
 * url_option/js_error/json/other、以及非 DNS 的 network）只算弱信号；站点层失败才算强信号，
 * 且要 hub 自身状态配合才落 legadoError（在 legadoLink.applyHubCheck 里判）。
 */

// legado CheckSourceShared 校验失败写入的 group（官方口径：任何含"失效"的分组，或"校验超时"）
const LEGADO_GROUP_FAIL = /失效|校验超时/i
// legado addErrorComment 写入的注释前缀
const LEGADO_COMMENT_ERR = /\/\/\s*Error\s*:/i
// 形如 http(s)://... 的 URL 抽取（放宽到中文/常见 URL 字符）
const URL_RE = /https?:\/\/[^\s"'<>`\\]+/gi
// hub-check FAILED 的强信号类别：站点层失败（服务端错误/反爬/私网拦截）
const HUB_CHECK_STRONG_CATEGORIES = ['http_4xx', 'http_5xx', 'ssrf']
// network 类只有「域名解析失败」算强信号（站点可能已废）；超时/连接重置算弱（可能只是网络天气）
const HUB_CHECK_DNS_FAIL_RE = /ENOTFOUND|EAI_AGAIN|NXDOMAIN|ENODATA|dns_no_such_host|域名解析失败|DNS\s*解析失败/i

/**
 * hub-check 单条失败条目的信号强度：'strong'（站点层失败，可能是坏源）| 'weak'（引擎差异，不标坏源）。
 *   - 强信号：category ∈ http_4xx / http_5xx / ssrf；network 且错误为域名解析失败
 *   - 弱信号：parse_query / url_option / js_error / json / other，以及 network 的超时/连接重置
 */
function hubCheckStrength(category, error) {
  const cat = String(category || '').toLowerCase()
  if (HUB_CHECK_STRONG_CATEGORIES.includes(cat)) return 'strong'
  if (cat === 'network' && HUB_CHECK_DNS_FAIL_RE.test(String(error || ''))) return 'strong'
  return 'weak'
}

/** 一条 hub-check 的 FAILED 结果 → 归一 entry { url, reason, raw, source, category, signal } */
function hubCheckEntry(it) {
  if (!it || typeof it !== 'object') return null
  const url = trimUrl(it.url || it.bookSourceUrl || '')
  if (!url) return null
  const category = String(it.category || 'other').slice(0, 20)
  const error = String(it.error || '').slice(0, 200)
  const reason = (category + (error ? '：' + error : '')).slice(0, 120)
  const raw = String(it.error || JSON.stringify({ status: it.status, category, latencyMs: it.latencyMs, resultCount: it.resultCount })).slice(0, 300)
  return { url, reason, raw, source: 'legado-check', category, signal: hubCheckStrength(category, error) }
}

/** 从一个 /api/sources/hub-check 响应 { results:[...] } 归一：只收 status==='FAILED' 的条目，OK/EMPTY 忽略 */
function normalizeHubCheck(resp) {
  const out = []
  if (!resp || typeof resp !== 'object' || !Array.isArray(resp.results)) return out
  const seen = new Set()
  for (const it of resp.results) {
    if (!it || typeof it !== 'object') continue
    if (String(it.status || '').toUpperCase() !== 'FAILED') continue
    const e = hubCheckEntry(it)
    if (!e || seen.has(e.url)) continue
    seen.add(e.url)
    out.push(e)
  }
  return out
}

/**
 * 官方新版 LegadoTeam 的独立校验状态表 BookSourceCheckState（device-local 元数据，
 * 不随书源导出/备份，见架构文档 §路径A）。/getBookSourceCheckStates 返回 { states:[...] }：
 *   { bookSourceUrl, status: 'FAILED'|'PASSED'|'UNCHECKABLE', detail, checkedAt, revision }
 * 只收 FAILED：归一为 { url, reason(detail), raw, source:'legado-check' }；PASSED/UNCHECKABLE 一律忽略
 * （绝不能把通过的源标成报错）。与 hub-check 的 {results} 区分：这里认 {states} 包裹或 state 数组，
 * 且以 bookSourceUrl + status 枚举判定，不碰书源实体的 group/comment 逻辑。
 */
function normalizeCheckStates(resp) {
  const out = []
  if (!resp || typeof resp !== 'object') return out
  // 官方新版 web API 包一层 data：{ data:{ states:[...] }, isSuccess:true }
  if (resp.data && typeof resp.data === 'object' && !Array.isArray(resp.data)) resp = resp.data
  // 只认明确的 {states:[...]} 包裹或纯 state 数组；避免把 hub-check 的 {results} 误当新版
  let states = null
  if (Array.isArray(resp.states)) states = resp.states
  else if (Array.isArray(resp)) {
    // 纯数组：仅当元素带 status 且是新版枚举时按 state 处理，否则交给实体分支（书源数组）
    const looksLikeState = resp.some(it => it && typeof it === 'object' && it.bookSourceUrl && /^(FAILED|PASSED|UNCHECKABLE)$/i.test(String(it.status || '')))
    if (!looksLikeState) return out
    states = resp
  }
  if (!states) return out
  const seen = new Set()
  for (const it of states) {
    if (!it || typeof it !== 'object') continue
    const st = String(it.status || '').toUpperCase()
    if (st !== 'FAILED' && st !== 'PASSED') continue // UNCHECKABLE/其它忽略；FAILED 走标注、PASSED 走回填
    const u = trimUrl(it.bookSourceUrl || it.url || '')
    if (!u || seen.has(u)) continue
    seen.add(u)
    const detail = String(it.detail || '').trim()
    const reason = detail.slice(0, 120)
    const raw = String(it.raw || detail || JSON.stringify({ status: it.status, checkedAt: it.checkedAt, revision: it.revision })).slice(0, 300)
    out.push({ url: u, reason, raw, source: 'legado-check', status: st,
      checkedAt: Number(it.checkedAt) || 0, revision: it.revision == null ? '' : String(it.revision) })
  }
  return out
}

function trimUrl(u) { return String(u == null ? '' : u).trim().replace(/[)\]}>.,;'"，。；、]+$/u, '') }

/** 从一个 legado 书源实体（/getBookSources 的项）识别是否被判失效，返回 { reason, raw } 或 null */
function legadoEntityFailure(item) {
  if (!item || typeof item !== 'object') return null
  const group = String(item.bookSourceGroup || '')
  const comment = String(item.bookSourceComment || '')
  const parts = []
  // group 里可能逗号/分隔符混排
  const groups = group.split(/[,，\s]+|[#;&|]/).map(s => s.trim()).filter(Boolean)
  for (const g of groups) if (LEGADO_GROUP_FAIL.test(g)) parts.push(g)
  const cm = comment.match(LEGADO_COMMENT_ERR)
  if (cm) {
    // 取 // Error 之后到行尾的内容
    const m2 = comment.match(/\/\/\s*Error\s*:\s*([^\n]*)/i)
    if (m2) parts.push('Error: ' + m2[1].trim())
    else parts.push('Error')
  }
  if (!parts.length) return null
  return { reason: parts.slice(0, 3).join(' ').slice(0, 120), raw: (parts.join(' | ')).slice(0, 300) }
}

/** 找 item 里的 URL（实体用 bookSourceUrl；普通对象用 url/urls） */
function pickUrl(it) {
  if (!it) return ''
  if (typeof it === 'string') return trimUrl(it)
  if (it.bookSourceUrl) return trimUrl(it.bookSourceUrl)
  if (it.url) return trimUrl(it.url)
  return ''
}

function pushUniq(list, seen, entry) {
  const u = entry && entry.url
  if (!u || seen.has(u)) return
  seen.add(u)
  list.push(entry)
}

/**
 * 归一任意输入为 [{ url, reason, raw, source, status? }]。
 * @param {any} input  { urls, items, text } 或字符串或数组
 * @param {object} opts 可选：{ statuses:['PASSED'] } 只保留指定状态（FAILED/PASSED）；不传则行为不变（默认仍只收 FAILED）
 */
function normalizeReport(input, opts) {
  const out = []
  const seen = new Set()

  const addText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return
    // 先尝试当 JSON 解析（getBookSources 的返回 / 书源数组 / hub-check 响应）
    let parsed = null
    const tx = text.trim()
    if (tx.startsWith('[') || tx.startsWith('{')) {
      try { parsed = JSON.parse(tx) } catch (e) { parsed = null }
    }
    if (parsed != null) { addHubOrEntity(parsed); return }
    // 否则按文本行扫 URL，行内 URL 后面的说明当作 reason
    const lines = text.split(/\r?\n/)
    for (const line of lines) {
      const s = line.trim()
      if (!s || s.startsWith('#')) continue
      const re = new RegExp(URL_RE.source, 'gi')
      let m
      let found = false
      while ((m = re.exec(line))) {
        found = true
        const u = trimUrl(m[0])
        const after = line.slice(m.index + m[0].length).replace(/^[\s,|:：\t]+/, '').trim()
        // 整行就是一个 URL（或 URL 后面只有注释文字）
        const reason = after ? (after.length <= 120 ? after : after.slice(0, 120)) : ''
        pushUniq(out, seen, { url: u, reason, raw: reason, source: 'text' })
      }
      if (found) continue
      // 非 URL 行但可能像 url（无协议）：若含常见 URL 形态则跳过，避免把普通中文行当 URL
    }
  }

  const addHubOrEntity = (obj) => {
    if (obj && typeof obj === 'object' && !Array.isArray(obj) && Array.isArray(obj.results)) {
      for (const e of normalizeHubCheck(obj)) pushUniq(out, seen, e)
      return
    }
    if (obj && typeof obj === 'object' && !Array.isArray(obj) &&
        (Array.isArray(obj.states) || (obj.data && Array.isArray(obj.data.states)))) {
      for (const e of normalizeCheckStates(obj)) pushUniq(out, seen, e)
      return
    }
    if (Array.isArray(obj)) {
      const states = normalizeCheckStates(obj)
      if (states.length) { for (const e of states) pushUniq(out, seen, e); return }
    }
    addEntity(obj)
  }

  const addEntity = (obj) => {
    if (Array.isArray(obj)) { for (const it of obj) addEntity(it); return }
    if (!obj || typeof obj !== 'object') return
    // 包裹容器：{ bookSources: [...] } / { items: [...] } 等
    if (!obj.bookSourceUrl && Array.isArray(obj.bookSources)) { addEntity(obj.bookSources); return }
    if (!obj.bookSourceUrl && Array.isArray(obj.items)) { addEntity(obj.items); return }
    const u = pickUrl(obj)
    if (!u) return
    const fail = legadoEntityFailure(obj)
    const rawReason = obj.reason || obj.error || obj.detail || ''
    if (fail) pushUniq(out, seen, { url: u, reason: fail.reason, raw: obj.bookSourceComment ? fail.raw : fail.raw, source: 'legado-check' })
    else if (rawReason) pushUniq(out, seen, { url: u, reason: String(rawReason).slice(0, 120), raw: String(obj.raw || rawReason).slice(0, 300), source: 'report' })
    else pushUniq(out, seen, { url: u, reason: '用户上报 legado 端不可用', raw: '', source: 'report' })
  }

  const addUrls = (urls) => {
    if (typeof urls === 'string') { addText(urls); return }
    if (!Array.isArray(urls)) return
    for (const it of urls) {
      if (typeof it === 'string') pushUniq(out, seen, { url: trimUrl(it), reason: '', raw: '', source: 'report' })
      else addEntity(it)
    }
  }

  if (typeof input === 'string') addText(input)
  else if (Array.isArray(input)) {
    // 纯数组：先试新版 check_states（元素带 status 枚举），否则按 URL/书源数组处理
    const states = normalizeCheckStates(input)
    if (states.length) { for (const e of states) pushUniq(out, seen, e) }
    else addUrls(input)
  }
  else if (input && typeof input === 'object') {
    // 官方新版 web API 包一层 data：{ data:{states:[...]}, isSuccess:true }
    const statesObj = (Array.isArray(input.states) || (input.data && Array.isArray(input.data.states))) ? input : null
    // hub-check 响应 { results:[...] }：只收 FAILED
    if (Array.isArray(input.results)) addHubOrEntity(input)
    // 官方新版 /getBookSourceCheckStates 响应 { states:[...] } 或 { data:{states} }：只收 FAILED
    if (statesObj) addHubOrEntity(statesObj)
    if (input.items) { if (Array.isArray(input.items)) for (const it of input.items) addEntity(it); }
    if (input.urls) addUrls(input.urls)
    if (input.text) addText(input.text)
    const hasStates = !!statesObj
    if (!input.items && !input.urls && !input.text && !Array.isArray(input.results) && !hasStates && (input.bookSourceUrl || input.bookSources)) addEntity(input)
  }
  const want = opts && opts.statuses
  if (want && want.length) return out.filter(e => want.includes(e.status || 'FAILED'))
  // 默认只收 FAILED（PASSED 必须显式 opts.statuses 才取），保证 applyReport 等旧调用行为不变
  return out.filter(e => (e.status || 'FAILED') === 'FAILED')
}

module.exports = {
  normalizeReport, normalizeHubCheck, normalizeCheckStates, hubCheckStrength, legadoEntityFailure,
  LEGADO_GROUP_FAIL, LEGADO_COMMENT_ERR, HUB_CHECK_STRONG_CATEGORIES
}
