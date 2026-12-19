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
 *   2. URL 清单（每行一个，允许带 http(s):// 前缀、尾部注释）；
 *   3. 任意文本：用正则抠出所有 http(s) URL 及其后面一行的行尾说明。
 * 去重（同 URL 只留一条，保留第一条的 reason/raw），保持出现顺序。
 */

// legado CheckSourceShared 校验失败写入的 group（官方口径：任何含"失效"的分组，或"校验超时"）
const LEGADO_GROUP_FAIL = /失效|校验超时/i
// legado addErrorComment 写入的注释前缀
const LEGADO_COMMENT_ERR = /\/\/\s*Error\s*:/i
// 形如 http(s)://... 的 URL 抽取（放宽到中文/常见 URL 字符）
const URL_RE = /https?:\/\/[^\s"'<>`\\]+/gi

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
 * 归一任意输入为 [{ url, reason, raw, source }]。
 * @param {any} input  { urls, items, text } 或字符串或数组
 */
function normalizeReport(input) {
  const out = []
  const seen = new Set()

  const addText = (text) => {
    if (typeof text !== 'string' || !text.trim()) return
    // 先尝试当 JSON 解析（getBookSources 的返回 / 书源数组）
    let parsed = null
    const tx = text.trim()
    if (tx.startsWith('[') || tx.startsWith('{')) {
      try { parsed = JSON.parse(tx) } catch (e) { parsed = null }
    }
    if (parsed != null) { addEntity(parsed); return }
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
  else if (Array.isArray(input)) addUrls(input)
  else if (input && typeof input === 'object') {
    if (input.items) { if (Array.isArray(input.items)) for (const it of input.items) addEntity(it); }
    if (input.urls) addUrls(input.urls)
    if (input.text) addText(input.text)
    if (!input.items && !input.urls && !input.text && (input.bookSourceUrl || input.bookSources)) addEntity(input)
  }
  return out
}

module.exports = { normalizeReport, legadoEntityFailure, LEGADO_GROUP_FAIL, LEGADO_COMMENT_ERR }
