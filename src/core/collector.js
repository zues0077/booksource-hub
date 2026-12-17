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
 * 加速通道：把原始 URL 按 mirror 配置改写成加速地址，只用于实际请求。
 * 原 URL 仍作去重主键 / cursor 键 / 限流键，保证换通道不产生重复源。
 * mirror 支持字符串（旧格式：单个模板，用 {url} 占位或自动拼前缀）与数组（通道对象）。
 * 通道对象：{ id, label, type: 'prefix'|'template'|'replace', value, enabled }
 */
function applyMirror(url, mirror) {
  if (!mirror) return url
  let list = mirror
  if (typeof mirror === 'string') list = [{ type: 'prefix', value: mirror, enabled: true }]
  if (!Array.isArray(list)) return url
  for (const m of list) {
    if (!m || m.enabled === false || !m.value) continue
    try {
      if (m.type === 'template' || String(m.value).includes('{url}')) {
        return String(m.value).replace(/\{url\}/g, encodeURIComponent(url))
      }
      if (m.type === 'replace') {
        // value 形如 "源前缀=>目标前缀"
        const [from, to] = String(m.value).split('=>')
        if (from && to && url.startsWith(from)) return to + url.slice(from.length)
      }
      // 默认 prefix：仅 GitHub raw / jsdelivr 类拼前缀
      if (/^https?:\/\//.test(url)) return String(m.value).replace(/\/$/, '') + '/' + url
    } catch (e) { /* 单条通道失败继续下一条 */ }
  }
  return url
}

/**
 * SSRF 可选校验：默认关闭；开启后拦截私网/回环/链路本地，命中白名单则放行。
 * 返回 null=放行，字符串=拒绝原因。校验对象用 mirror 改写后的实际请求 URL，防止加速通道绕过。
 */
async function assertSafeRequestUrl(rawUrl, reqUrl, cfg) {
  if (!(cfg && cfg.ssrfGuard)) return null // 默认关闭，完全不改变现有采集行为
  const target = String(reqUrl || rawUrl || '')
  let host
  try { host = new URL(target).hostname } catch (e) { return '目标 URL 非法，无法校验' }
  if (!host) return '目标 URL 无主机名'
  const norm = x => String(x || '').trim().toLowerCase().replace(/\.$/, '')
  const allow = (Array.isArray(cfg.ssrfAllowHosts) ? cfg.ssrfAllowHosts : []).map(norm)
  const h = norm(host)
  if (allow.includes(h)) return null
  const resolved = await net.resolveHostIps(host)
  const bad = (resolved.ips || []).find(ip => net.isPrivateIp(ip) && !allow.includes(norm(ip)))
  if (!resolved.ok || bad) {
    return '目标解析到私网/回环(' + (bad || 'DNS 解析失败') + ')，已拒绝；如属合法内网上游请配置 collect.ssrfAllowHosts'
  }
  return null
}

/**
 * 采集单个上游
 * @returns {Promise<{ok, added, updated, failed, items, error, sha256}>}
 */
async function collectOne(upstream, cfg, state, opts) {
  const dryRun = !!(opts && opts.dryRun)
  const url = String(upstream.url || '').trim()
  const isGitee = String(upstream.type || '').toLowerCase() === 'gitee'
  if (!url && !isGitee) return { ok: false, error: '上游 URL 为空', items: [] }
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/json,*/*' }, upstream.headers || {})
  // GitHub Token：仅对 GitHub 类上游/api 注入，提升 API 限额 60→5000/h
  const token = String((cfg && cfg.githubToken) || '')
  const isGitHub = /github|api\.github\.com/i.test(upstream.type || '') || /api\.github\.com|github\.com/i.test(url)
  if (token && isGitHub && !isGitee) {
    headers['Authorization'] = 'Bearer ' + token
    headers['Accept'] = 'application/vnd.github+json'
  }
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
      // 加速通道只改实际请求 URL；去重/限流/cursor 仍用原始 url
      const reqUrl = applyMirror(url, cfg.mirror)
      if (reqUrl !== url) pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 走加速通道: ' + reqUrl.slice(0, 80) })
      const blockReason = await assertSafeRequestUrl(url, reqUrl, cfg)
      if (blockReason) {
        pushLog({ module: '采集', level: 'warn', msg: upstream.name + ' SSRF 拦截：' + blockReason + '（' + reqUrl.slice(0, 80) + '）' })
        return { ok: false, error: 'SSRF 拦截: ' + blockReason, items: [] }
      }
      res = await net.fetchWithTimeout(reqUrl, { headers: condHeaders, redirect: 'follow' }, timeoutMs)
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

  // raw 快照落盘（dryRun 跳过；超限只存摘要防大包 OOM）
  if (!dryRun) {
    try {
      const rawDir = store.dataPath('raw', upstream.id)
      fs.mkdirSync(rawDir, { recursive: true })
      const maxBytes = Number(cfg.rawMaxBytes) || 20 * 1024 * 1024
      const bytes = Buffer.byteLength(text, 'utf-8')
      if (bytes > maxBytes) {
        const digest = {
          oversized: true, bytes, sha256: hash, fetchedAt: Date.now(),
          note: '原始响应超限，仅存摘要；内容已归一入池'
        }
        fs.writeFileSync(require('node:path').join(rawDir, 'snapshot-' + Date.now() + '.json'), JSON.stringify(digest), 'utf-8')
        pushLog({ module: '采集', level: 'warn', msg: upstream.name + ' raw 超限(' + (bytes / 1024 / 1024).toFixed(1) + 'MB)，只存摘要' })
      } else {
        fs.writeFileSync(require('node:path').join(rawDir, 'snapshot-' + Date.now() + '.json'), text, 'utf-8')
      }
    } catch (e) { pushLog({ module: '采集', level: 'warn', msg: 'raw 快照写入失败: ' + String(e.message).slice(0, 60) }) }
  }

  // 解析
  const parsed = parser.parseSourceList(text, upstream.kind || 'bookSource')
  // {"sourceUrls":[...]} 链接清单：本版不逐个下载，但必须显式提示，不能静默得 0 条
  const skippedUrls = Array.isArray(parsed.urlList) ? parsed.urlList.length : 0
  if (skippedUrls) {
    pushLog({ module: '采集', level: 'warn', msg: upstream.name + ' 返回的是链接清单(' + skippedUrls + ' 个 URL)，本版采集器只解析书源本体，未逐个下载；请在管理台确认是否需要二次下载支持' })
  }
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

  pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 采到 ' + parsed.items.length + ' 条，归一保留 ' + items.length + ' 条' + (skippedUrls ? '；跳过链接清单 ' + skippedUrls + ' 个' : '') })
  return { ok: true, added: items.length, failed: parsed.errors.length, items, sha256: hash, skippedUrls }
}

/** 采集全部启用上游（串行） */
async function collectAll(cfg, upstreams, state, opts) {
  const results = []
  const allItems = []
  const force = !!(opts && opts.force)
  for (const up of upstreams.filter(u => u.enabled !== false)) {
    // 单上游采集间隔：最近采集过且未到期则跳过（force 忽略）
    const ih = Number(up.intervalHours) || 0
    if (ih > 0 && !force) {
      const last = (state.lastRun && state.lastRun[up.id]) || 0
      if (last && Date.now() - last < ih * 3600 * 1000) {
        results.push({ upstreamId: up.id, name: up.name, ok: true, added: 0, error: '', skipped: 'interval' })
        continue
      }
    }
    try {
      const r = await collectOne(up, cfg, state)
      results.push({ upstreamId: up.id, name: up.name, ok: r.ok, added: r.added || 0, error: r.error || '', skippedUrls: r.skippedUrls || 0 })
      if (r.items && r.items.length) allItems.push(...r.items.map(x => Object.assign({ _kind: up.kind || 'bookSource' }, x)))
    } catch (e) {
      results.push({ upstreamId: up.id, name: up.name, ok: false, error: String(e.message).slice(0, 100) })
    }
  }
  return { results, items: allItems }
}

module.exports = { collectOne, collectAll, sha256, fetchGiteeContent, decodeGiteeContent, giteeApiUrl, applyMirror, assertSafeRequestUrl }
