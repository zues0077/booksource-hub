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

/** yck 列表页提 id：兼容 name/value 两种顺序，全局去重保序 */
function extractYckIds(html) {
  const s = String(html || '')
  const ids = []
  const seen = new Set()
  const regs = [
    /name="ids\[\]"[^>]*value="(\d+)"/g,
    /value="(\d+)"[^>]*name="ids\[\]"/g
  ]
  for (const re of regs) {
    let m
    while ((m = re.exec(s))) {
      if (!seen.has(m[1])) { seen.add(m[1]); ids.push(m[1]) }
    }
  }
  return ids
}

/** yck 批量取详情 URL：每批 id 用 '-' 拼（站点契约只认 '-'） */
function buildYckBatchUrl(base, app, sub, ids) {
  const b = String(base || '').replace(/\/+$/, '')
  return b + '/' + app + '/' + sub + '/jsons?id=' + (Array.isArray(ids) ? ids.join('-') : String(ids || ''))
}

/** 裸 IP:端口源判定（IPv4，含端口）——这类源高风险，采集时过滤 */
function isBareIpUrl(u) {
  try {
    const h = new URL(String(u || '')).hostname
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(h)
  } catch (e) { return false }
}

function safeJsonArray(txt) {
  try { const j = JSON.parse(String(txt || '')); return Array.isArray(j) ? j : null }
  catch (e) { return null }
}

async function defaultFetchText(url, headers, timeoutMs) {
  const res = await net.fetchWithTimeout(url, { headers, redirect: 'follow' }, timeoutMs)
  if (!res.ok) throw new Error('HTTP ' + res.status)
  return net.readText(res, timeoutMs)
}

/**
 * yck 两段式采集：列表页翻页取全部 id → jsons?id= 批量取详情 → 归一入池。
 * 主域失败自动切备域；裸IP源过滤；批间/页间限速。deps 用于离线测试注入 fetch/sleep。
 */
async function fetchYckSite(upstream, cfg, state, opts, deps) {
  cfg = cfg || {}
  opts = opts || {}
  const base = String(upstream.url || '').trim().replace(/\/+$/, '')
  if (!base) return { ok: false, error: 'yck 上游 URL 为空', items: [] }
  const fetchText = (deps && deps.fetchText) || defaultFetchText
  const sleepFn = (deps && deps.sleep) || net.sleep
  const timeoutMs = Number(cfg.timeoutMs) || 20000
  const batchSize = Math.max(1, Number(upstream.batchSize) || 25)
  const maxPages = Math.max(1, Number(upstream.maxPages) || 10)
  const pageInterval = Number(upstream.pageIntervalMs) || 1200
  const batchInterval = Number(upstream.batchIntervalMs) || 900
  const backup = String(upstream.backupUrl || '').trim().replace(/\/+$/, '')
  const bases = [base, backup].filter(Boolean)
  const startPage = Math.max(1, Number(upstream.startPage) || 1)
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/json,text/html,*/*' }, upstream.headers || {})
  const endpoints = (Array.isArray(upstream.endpoints) && upstream.endpoints.length)
    ? upstream.endpoints
    : [{ app: 'yuedu', sub: 'shuyuan', kind: upstream.kind || 'bookSource' }]

  const rawItems = []
  const seenUrl = new Set()
  const allIds = []
  const stats = []
  let usedBase = base

  for (const ep of endpoints) {
    const app = String(ep.app || 'yuedu')
    const sub = String(ep.sub || 'shuyuan')
    const epKind = ep.kind || upstream.kind || 'bookSource'
    // 端点级页码覆盖：优先用端点自己的 startPage/maxPages，否则回退上游全局值。
    // 场景：书源端点分批采 11-25 页，但订阅端点只有 4 页，需从 1 页起。
    const epStartPage = Math.max(1, Number(ep.startPage) || startPage)
    const epMaxPages = Math.max(1, Number(ep.maxPages) || maxPages)
    const seenIds = new Set()
    const ids = []
    let declared = Infinity
    let reachedEnd = false
    for (let page = epStartPage; page <= epMaxPages; page++) {
      let html = '', curBase = ''
      for (const b of bases) {
        try {
          const listUrl = b + '/' + app + '/' + sub + '/index.html?page=' + page
          const t = await fetchText(listUrl, headers, timeoutMs)
          if (extractYckIds(t).length) { html = t; curBase = b; break }
        } catch (e) { /* 主域失败切备域 */ }
      }
      if (!html) {
        if (page === epStartPage) pushLog({ module: '采集', level: 'warn', msg: upstream.name + ' ' + app + '/' + sub + ' 列表页取不到 id，跳过该端点' })
        reachedEnd = true
        break
      }
      usedBase = curBase
      const m = String(html).match(/共有\s*(\d+)\s*条/)
      if (m) declared = Math.min(declared, Number(m[1]))
      const pageIds = extractYckIds(html).filter(id => !seenIds.has(id))
      if (!pageIds.length) { reachedEnd = true; break }
      pageIds.forEach(id => seenIds.add(id))
      ids.push(...pageIds)
      state.cursors = state.cursors || {}
      state.cursors[upstream.id + ':yckPage'] = page // 页码级断点：本轮采到第几页
      if (ids.length >= declared || page >= epMaxPages) { reachedEnd = true; break }
      if (page < epMaxPages) await sleepFn(pageInterval)
    }
    allIds.push(...ids)
    stats.push(app + '/' + sub + ':' + epStartPage + '-' + (epStartPage + Math.max(0, ids.length / 100 | 0)) + 'p/' + ids.length + 'id')
    for (let i = 0; i < ids.length; i += batchSize) {
      const batchUrl = buildYckBatchUrl(usedBase, app, sub, ids.slice(i, i + batchSize))
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const txt = await fetchText(batchUrl, headers, timeoutMs)
          const arr = safeJsonArray(txt)
          if (arr) {
            for (const x of arr) {
              const u = String((x && (x.bookSourceUrl || x.sourceUrl || x.url)) || '')
              if (!u || isBareIpUrl(u) || seenUrl.has(u)) continue
              seenUrl.add(u)
              // 标注来源 app/子目录：供 parser 写进 _meta.yckApp/_meta.endpoint，按 yck 端点精确区分来源
              rawItems.push(Object.assign({}, x, { _kind: epKind, _yckApp: app, _yckSub: sub }))
            }
            break
          }
        } catch (e) { /* 失败重试一次 */ }
        if (attempt === 0) await sleepFn(batchInterval)
      }
      if (i + batchSize < ids.length) await sleepFn(batchInterval)
    }
  }

  const hash = sha256(upstream.id + '|' + startPage + '|' + maxPages + '|' + allIds.join('-') + '|' + rawItems.length)
  const prev = (state.cursors && state.cursors[upstream.id]) || {}
  state.cursors = state.cursors || {}
  state.lastRun = state.lastRun || {}
  state.lastRun[upstream.id] = Date.now()
  if (prev.sha256 === hash && !opts.dryRun) {
    pushLog({ module: '采集', level: 'info', msg: upstream.name + ' yck 无新增 id，跳过' })
    return withStats({ ok: true, items: [], sha256: hash, unchanged: true }, { skippedReason: 'unchanged' })
  }

  const items = []
  for (const x of rawItems) {
    const n = x._kind === 'rssSource'
      ? parser.normalizeRssSource(x, upstream.id)
      : parser.normalizeBookSource(x, upstream.id)
    if (n) items.push(Object.assign({ _kind: x._kind || 'bookSource' }, n))
  }
  state.cursors[upstream.id] = Object.assign({}, prev, {
    sha256: hash, fetchedAt: Date.now(), total: rawItems.length, kept: items.length,
    yckStats: stats.join(' | ')
  })
  pushLog({ module: '采集', level: 'info', msg: upstream.name + ' yck 采到 ' + rawItems.length + ' 条(' + stats.join(',') + ')，归一保留 ' + items.length + ' 条' })
  const retStats = emptyCollectStats()
  retStats.fetched = rawItems.length
  retStats.skippedReasons.unsupportedFormat = Math.max(0, rawItems.length - items.length)
  retStats.skipped = retStats.skippedReasons.unsupportedFormat
  return Object.assign(retStats, { ok: true, items, sha256: hash })
}

/**
 * yiove API 两段式采集：metaUrl 取 total/pages → import 模板分批取标准 Legado 数组。
 * 单次区间 20~40 条（更大 422/超时），串行控频。deps 用于离线测试注入。
 */
async function fetchYioveSite(upstream, cfg, state, opts, deps) {
  cfg = cfg || {}
  opts = opts || {}
  const tpl = String(upstream.url || '').trim()
  const metaTpl = String(upstream.metaUrl || '').trim()
  if (!tpl || tpl.indexOf('{start}') < 0 || tpl.indexOf('{end}') < 0) {
    return { ok: false, error: 'yioveApi 上游 URL 需含 {start}-{end} 模板', items: [] }
  }
  const fetchText = (deps && deps.fetchText) || defaultFetchText
  const sleepFn = (deps && deps.sleep) || net.sleep
  const timeoutMs = Number(cfg.timeoutMs) || 30000
  const batchSize = Math.max(1, Number(upstream.batchSize) || 40)
  const maxItems = Math.max(0, Number(upstream.maxItems) || 0) // 0=不限（全量）
  const batchInterval = Number(upstream.batchIntervalMs) || 800
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/json' }, upstream.headers || {})

  // 1) 元数据：total / pages
  let total = 0
  if (metaTpl) {
    const metaUrl = metaTpl.replace(/\{page\}/g, '1')
    try {
      const metaText = await fetchText(metaUrl, headers, timeoutMs)
      const j = safeJsonArray(metaText) || (() => { try { return JSON.parse(metaText) } catch (e) { return null } })()
      if (j && typeof j === 'object') total = Number(j.total) || 0
    } catch (e) { return { ok: false, error: 'yiove meta 请求失败: ' + String(e.message).slice(0, 80), items: [] } }
  }
  if (!total) return { ok: false, error: 'yiove meta 未取到 total（无法分页）', items: [] }

  const limit = maxItems > 0 ? Math.min(total, maxItems) : total
  const rawItems = []
  const seenUrl = new Set()
  for (let start = 1; start <= limit; start += batchSize) {
    const end = Math.min(start + batchSize - 1, limit)
    const url = tpl.replace(/\{start\}/g, String(start)).replace(/\{end\}/g, String(end))
    let arr = null
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const txt = await fetchText(url, headers, timeoutMs)
        arr = safeJsonArray(txt)
        if (arr) break
      } catch (e) { /* 重试一次 */ }
      if (attempt === 0) await sleepFn(batchInterval)
    }
    if (!arr) {
      pushLog({ module: '采集', level: 'warn', msg: upstream.name + ' yiove ' + start + '-' + end + ' 取不到数组，跳过该批' })
    } else {
      for (const x of arr) {
        const u = String((x && (x.bookSourceUrl || x.url)) || '')
        if (!u || isBareIpUrl(u) || seenUrl.has(u)) continue
        seenUrl.add(u)
        rawItems.push(Object.assign({}, x, { _kind: upstream.kind || 'bookSource' }))
      }
    }
    if (end < limit) await sleepFn(batchInterval)
  }

  const hash = sha256(upstream.id + '|' + limit + '|' + rawItems.length)
  const prev = (state.cursors && state.cursors[upstream.id]) || {}
  state.cursors = state.cursors || {}
  state.lastRun = state.lastRun || {}
  state.lastRun[upstream.id] = Date.now()
  if (prev.sha256 === hash && !opts.dryRun) {
    pushLog({ module: '采集', level: 'info', msg: upstream.name + ' yiove 区间无变化，跳过' })
    return withStats({ ok: true, items: [], sha256: hash, unchanged: true }, { skippedReason: 'unchanged' })
  }

  const items = []
  for (const x of rawItems) {
    const n = x._kind === 'rssSource'
      ? parser.normalizeRssSource(x, upstream.id)
      : parser.normalizeBookSource(x, upstream.id)
    if (n) items.push(Object.assign({ _kind: x._kind || 'bookSource' }, n))
  }
  state.cursors[upstream.id] = Object.assign({}, prev, {
    sha256: hash, fetchedAt: Date.now(), total: rawItems.length, kept: items.length, yioveTotal: total
  })
  pushLog({ module: '采集', level: 'info', msg: upstream.name + ' yiove 取 ' + rawItems.length + ' 条(共' + total + ')，归一保留 ' + items.length + ' 条' })
  const retStats = emptyCollectStats()
  retStats.fetched = rawItems.length
  retStats.skippedReasons.unsupportedFormat = Math.max(0, rawItems.length - items.length)
  retStats.skipped = retStats.skippedReasons.unsupportedFormat
  return Object.assign(retStats, { ok: true, items, sha256: hash })
}

/**
 * 批次4 统一采集统计（契约第一节）：
 * fetched=归一前原始候选数；added=真入池数（由 web 层 mergeCollected 填）；
 * updated=原位更新数（web 层填）；skipped/failed=计数 + reasons 细分对象。
 */
function emptyCollectStats() {
  return {
    fetched: 0, added: 0, updated: 0,
    skipped: 0, skippedReasons: { duplicate: 0, filtered: 0, unsupportedFormat: 0, emptyUrl: 0, unchanged: 0 },
    failed: 0, failedReasons: { parse: 0, network: 0, upstream: 0 }
  }
}
/** 把统计字段并入返回对象（业务字段优先，统计字段仅补缺失）——调用方用 reason 指明归类 */
function withStats(ret, patch) {
  const s = emptyCollectStats()
  if (patch && patch.fetched) s.fetched = patch.fetched
  if (patch && patch.skippedReason) { s.skippedReasons[patch.skippedReason] = (s.skippedReasons[patch.skippedReason] || 0) + 1; s.skipped++ }
  if (patch && patch.failedReason) { s.failedReasons[patch.failedReason] = (s.failedReasons[patch.failedReason] || 0) + 1; s.failed++ }
  return Object.assign(s, ret)
}

/**
 * 采集单个上游
 * @returns {Promise<{ok, fetched, added, updated, skipped, failed, items, error, sha256}>}
 */
async function collectOne(upstream, cfg, state, opts) {
  const dryRun = !!(opts && opts.dryRun)
  if (String(upstream.type || '').toLowerCase() === 'yck') {
    return fetchYckSite(upstream, cfg, state, opts)
  }
  if (String(upstream.type || '').toLowerCase() === 'yioveapi') {
    return fetchYioveSite(upstream, cfg, state, opts)
  }
  const url = String(upstream.url || '').trim()
  const isGitee = String(upstream.type || '').toLowerCase() === 'gitee'
  if (!url && !isGitee) return withStats({ ok: false, error: '上游 URL 为空', items: [] }, { failedReason: 'upstream' })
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
    if (!g.ok) return withStats({ ok: false, error: g.error, items: [] }, { failedReason: 'network' })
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
        return withStats({ ok: false, error: 'SSRF 拦截: ' + blockReason, items: [] }, { skippedReason: 'filtered' })
      }
      res = await net.fetchWithTimeout(reqUrl, { headers: condHeaders, redirect: 'follow' }, timeoutMs)
    } catch (e) {
      return withStats({ ok: false, error: '网络失败: ' + String(e.message).slice(0, 80), items: [] }, { failedReason: 'network' })
    }
    if (res.status === 304) {
      pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 304 未修改，跳过' })
      return withStats({ ok: true, items: [], sha256: prevCur.sha256 || '', unchanged: true, notModified: true }, { skippedReason: 'unchanged' })
    }
    if (!res.ok) return withStats({ ok: false, error: 'HTTP ' + res.status, items: [] }, { failedReason: 'network' })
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
    return withStats({ ok: true, items: [], sha256: hash, unchanged: true }, { skippedReason: 'unchanged' })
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
    items = parsed.items.map(x => parser.normalizeReplaceRule(x, upstream.id)).filter(Boolean)
  } else if (upstream.kind === 'tts') {
    items = parsed.items.map(x => parser.normalizeTts(x, upstream.id)).filter(Boolean)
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
  // 批次4：fetched=归一前候选；归一丢弃=unsupportedFormat；skippedUrls=链接清单(未逐个下载)归 filtered
  const retStats = emptyCollectStats()
  retStats.fetched = parsed.items.length
  retStats.skippedReasons.unsupportedFormat = Math.max(0, parsed.items.length - items.length)
  retStats.skipped = retStats.skippedReasons.unsupportedFormat
  retStats.skippedReasons.filtered = skippedUrls
  retStats.skipped += skippedUrls
  retStats.failed = parsed.errors.length
  retStats.failedReasons.parse = parsed.errors.length
  return Object.assign(retStats, { ok: true, items, sha256: hash, skippedUrls })
}

/** 采集全部启用上游（串行） */
async function collectAll(cfg, upstreams, state, opts) {
  const results = []
  const allItems = []
  const force = !!(opts && opts.force)
  const summary = emptyCollectStats() // 批次4：聚合每个上游结果，不再丢弃 failed/updated/unchanged
  const addResult = (r) => {
    results.push(r)
    for (const k of ['fetched', 'added', 'updated', 'skipped', 'failed']) summary[k] += (Number(r[k]) || 0)
    for (const k of Object.keys(summary.skippedReasons)) summary.skippedReasons[k] += (Number(r.skippedReasons && r.skippedReasons[k]) || 0)
    for (const k of Object.keys(summary.failedReasons)) summary.failedReasons[k] += (Number(r.failedReasons && r.failedReasons[k]) || 0)
  }
  for (const up of upstreams.filter(u => u.enabled !== false)) {
    // 单上游采集间隔：最近采集过且未到期则跳过（force 忽略）
    const ih = Number(up.intervalHours) || 0
    if (ih > 0 && !force) {
      const last = (state.lastRun && state.lastRun[up.id]) || 0
      if (last && Date.now() - last < ih * 3600 * 1000) {
        const r = emptyCollectStats()
        addResult(Object.assign(r, { upstreamId: up.id, name: up.name, ok: true, error: '', skipped: 'interval' }))
        continue
      }
    }
    try {
      const r = await collectOne(up, cfg, state)
      addResult(Object.assign({}, r, { upstreamId: up.id, name: up.name, error: r.error || '' }))
      if (r.items && r.items.length) allItems.push(...r.items.map(x => Object.assign({ _kind: up.kind || 'bookSource' }, x)))
    } catch (e) {
      const r = withStats({ ok: false, error: String(e.message).slice(0, 100) }, { failedReason: 'upstream' })
      addResult(Object.assign(r, { upstreamId: up.id, name: up.name }))
    }
  }
  return { results, items: allItems, summary }
}

module.exports = { collectOne, collectAll, sha256, fetchGiteeContent, decodeGiteeContent, giteeApiUrl, applyMirror, assertSafeRequestUrl, extractYckIds, buildYckBatchUrl, isBareIpUrl, fetchYckSite, fetchYioveSite, emptyCollectStats }
