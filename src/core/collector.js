'use strict'
/**
 * 采集：按上游白名单增量抓取 → 对比 sha256 → 写 raw 快照 → 交 parser。
 * 复用 net.js 的超时/限速；串行默认（workers=1）。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('./net')
const parser = require('./parser')
const store = require('./store')
const { pushLog } = require('./log')

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex') }

/** Gitee content 响应 → 文本（单文件 base64 / 目录数组） */
function decodeGiteeContent(j) {
  if (Array.isArray(j)) return null // 目录，由 fetchGiteeContent 递归处理
  const b64 = String((j && j.content) || '').replace(/\s+/g, '')
  if (!b64) return ''
  try { return Buffer.from(b64, 'base64').toString('utf-8') }
  catch (e) { return '' }
}

/** 构造 Gitee API URL（便于测试与复用） */
function giteeApiUrl(owner, repo, p) {
  const enc = s => encodeURIComponent(String(s || ''))
  return `https://gitee.com/api/v5/repos/${enc(owner)}/${enc(repo)}/contents/${String(p || '').replace(/^\/+/, '').split('/').map(enc).join('/')}`
}

/**
 * Gitee 取源：raw.giteeusercontent.com 会被解析到百度 IP 导致 TLS reset，
 * 唯一可靠路径是 gitee.com/api/v5/repos/{owner}/{repo}/contents/{path} 取 base64 解码。
 * 支持 path 为目录（返回数组，逐个取 .json）或单文件。
 */
async function fetchGiteeContent(upstream, headers, timeoutMs) {
  const owner = upstream.owner, repo = upstream.repo, p = String(upstream.path || '').replace(/^\/+/, '')
  if (!owner || !repo) return { ok: false, error: 'Gitee 上游缺 owner/repo', text: '' }
  const api = giteeApiUrl(owner, repo, p)
  await net.rateLimitAcquire('gitee.com')
  let res
  try {
    res = await net.fetchWithTimeout(api, { headers: Object.assign({ Accept: 'application/json' }, headers), redirect: 'follow' }, timeoutMs)
  } catch (e) { return { ok: false, error: 'Gitee API 网络失败: ' + String(e.message).slice(0, 80), text: '' } }
  if (!res.ok) return { ok: false, error: 'Gitee API HTTP ' + res.status, text: '' }

  let j
  try { j = await res.json() } catch (e) { return { ok: false, error: 'Gitee API 非 JSON', text: '' } }

  // 目录：递归取其中 .json / .txt 文件，拼成数组文本
  if (Array.isArray(j)) {
    const files = j.filter(x => x.type === 'file' && /\.(json|txt)$/i.test(x.name))
    const texts = []
    for (const f of files) {
      const one = await fetchGiteeContent(Object.assign({}, upstream, { path: f.path }), headers, timeoutMs)
      if (one.ok) texts.push(one.text)
    }
    return { ok: true, text: '[' + texts.map(t => t.replace(/^\uFEFF/, '').trim()).filter(Boolean).join(',') + ']' }
  }
  // 单文件：base64 解码
  const text = decodeGiteeContent(j)
  if (!text) return { ok: false, error: 'Gitee 文件无 content 或解码失败', text: '' }
  return { ok: true, text }
}

/**
 * 采集单个上游
 * @returns {Promise<{ok, added, updated, failed, items, error, sha256}>}
 */
async function collectOne(upstream, cfg, state) {
  const url = String(upstream.url || '').trim()
  const isGitee = String(upstream.type || '').toLowerCase() === 'gitee'
  if (!url && !isGitee) return { ok: false, error: '上游 URL 为空', items: [] }
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/json,*/*' }, upstream.headers || {})
  const timeoutMs = Number(cfg.timeoutMs) || 15000
  let text
  let respMeta = null

  if (String(upstream.type || '').toLowerCase() === 'gitee') {
    const g = await fetchGiteeContent(upstream, headers, timeoutMs)
    if (!g.ok) return { ok: false, error: g.error, items: [] }
    text = g.text
  } else {
    await net.rateLimitAcquire(url)
    // 条件请求：带上次 ETag/Last-Modified，吃 304 省配额（GitHub 官方最佳实践）
    const prevCur = (state.cursors && state.cursors[upstream.id]) || {}
    const condHeaders = Object.assign({}, headers)
    if (prevCur.etag) condHeaders['If-None-Match'] = prevCur.etag
    if (prevCur.lastModified) condHeaders['If-Modified-Since'] = prevCur.lastModified
    let res
    try {
      res = await net.fetchWithTimeout(url, { headers: condHeaders, redirect: 'follow' }, timeoutMs)
    } catch (e) {
      return { ok: false, error: '网络失败: ' + String(e.message).slice(0, 80), items: [] }
    }
    if (res.status === 304) {
      pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 304 未修改，跳过' })
      return { ok: true, added: 0, failed: 0, items: [], sha256: prevCur.sha256 || '', unchanged: true, notModified: true }
    }
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, items: [] }
    // 记录新的校验头，供下次条件请求（下面写 cursor 时一并落盘）
    respMeta = {
      etag: res.headers.get('etag') || '',
      lastModified: res.headers.get('last-modified') || ''
    }
    text = await net.readText(res, timeoutMs)
  }
  const hash = sha256(text)

  // 增量：sha256 未变则跳过
  const prev = (state.cursors && state.cursors[upstream.id]) || {}
  if (prev.sha256 === hash) {
    pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 无变化，跳过' })
    return { ok: true, added: 0, updated: 0, failed: 0, items: [], sha256: hash, unchanged: true }
  }

  // raw 快照落盘
  try {
    const rawDir = store.dataPath('raw', upstream.id)
    fs.mkdirSync(rawDir, { recursive: true })
    fs.writeFileSync(require('node:path').join(rawDir, 'snapshot-' + Date.now() + '.json'), text, 'utf-8')
  } catch (e) { pushLog({ module: '采集', level: 'warn', msg: 'raw 快照写入失败: ' + String(e.message).slice(0, 60) }) }

  // 解析
  const parsed = parser.parseSourceList(text, upstream.kind || 'bookSource')
  let items = []
  if (upstream.kind === 'rssSource') {
    items = parsed.items.map(x => parser.normalizeRssSource(x, upstream.id)).filter(Boolean)
  } else if (upstream.kind === 'replaceRule') {
    items = parsed.items.map(x => parser.normalizeReplaceRule(x)).filter(Boolean)
  } else {
    items = parsed.items.map(x => parser.normalizeBookSource(x, upstream.id)).filter(Boolean)
  }

  state.cursors = state.cursors || {}
  state.cursors[upstream.id] = Object.assign({}, state.cursors[upstream.id], {
    sha256: hash, fetchedAt: Date.now(), total: parsed.items.length, kept: items.length
  }, respMeta ? { etag: respMeta.etag || (state.cursors[upstream.id] || {}).etag, lastModified: respMeta.lastModified || (state.cursors[upstream.id] || {}).lastModified } : {})
  state.lastRun = state.lastRun || {}
  state.lastRun[upstream.id] = Date.now()

  pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 采到 ' + parsed.items.length + ' 条，归一保留 ' + items.length + ' 条' })
  return { ok: true, added: items.length, failed: parsed.errors.length, items, sha256: hash }
}

/** 采集全部启用上游（串行） */
async function collectAll(cfg, upstreams, state) {
  const results = []
  const allItems = []
  for (const up of upstreams.filter(u => u.enabled !== false)) {
    try {
      const r = await collectOne(up, cfg, state)
      results.push({ upstreamId: up.id, name: up.name, ok: r.ok, added: r.added || 0, error: r.error || '' })
      if (r.items && r.items.length) allItems.push(...r.items.map(x => Object.assign({ _kind: up.kind || 'bookSource' }, x)))
    } catch (e) {
      results.push({ upstreamId: up.id, name: up.name, ok: false, error: String(e.message).slice(0, 100) })
    }
  }
  return { results, items: allItems }
}

module.exports = { collectOne, collectAll, sha256, fetchGiteeContent, decodeGiteeContent, giteeApiUrl }
