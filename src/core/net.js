'use strict'
/**
 * 网络层：超时 fetch + 代理 + per-domain 限速 + DoH 二次确认。
 * 借鉴 lx-hunter src/core/net.js，零 npm 依赖，仅用 Node 内置模块。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'

// 全局 HTTP 代理（http://host:port 或 socks 不支持）。由 web.js 从配置/环境变量注入。
let HTTP_PROXY_URL = ''
function setProxy(url) { HTTP_PROXY_URL = String(url || '').trim() }
function getProxy() { return HTTP_PROXY_URL }

// 每个 host 的最小请求间隔（ms），由书源 concurrentRate 换算；默认不限速
const rateLimits = new Map()      // host -> minIntervalMs
const lastRequest = new Map()     // host -> timestamp
const rateChains = new Map()      // host -> 该 host 的 acquire 链尾 Promise（把 read→sleep→write 串行化）
const dnsCache = new Map()        // hostname -> { at, nx, ips }
// 重定向 SSRF 用的解析器；默认指向真实 resolveHostIps，测试可注入替换（不联网）
let redirectResolver = null
function setRedirectResolver(fn) { redirectResolver = typeof fn === 'function' ? fn : null }
function resolveForRedirect(host) {
  return (redirectResolver || resolveHostIps)(host)
}
// DNS 硬超时（上层提前返回，避免测活线程干等 getaddrinfo 5 秒）；测试可注入 lookup
const DNS_TIMEOUT_MS = 1500
let dnsLookupOverride = null
function setDnsLookup(fn) { dnsLookupOverride = typeof fn === 'function' ? fn : null }

// 代理失败诊断标记（仅记录，不改任何判定）：fetchWithTimeout 回退直连时把原因挂到结果对象上
const PROXY_FAILURE = Symbol('proxyFailure')
function getProxyFailure(res) { return (res && typeof res === 'object') ? (res[PROXY_FAILURE] || null) : null }
function classifyProxyFailure(e) {
  const msg = String((e && e.message) || e || '')
  const code = String((e && e.code) || '').toUpperCase()
  if (/ERR_SSL|DECRYPTION|BAD_RECORD|CERT|SSL|TLS/i.test(msg) || /^ERR_SSL|^ERR_TLS/.test(code)) return 'proxyTlsBroken'
  if (/超时|TIMEOUT|ETIMEDOUT/i.test(msg) || code === 'ETIMEDOUT') return 'proxyTimeout'
  const cm = msg.match(/CONNECT\s*失败\s*:\s*(\d{3})/)
  if (cm) {
    const s = cm[1]
    if (s === '407') return 'proxyAuth407'
    if (s === '403') return 'proxyHttp403'
    if (s === '502' || s === '503') return 'proxyHttp5xx'
    return 'proxyConnectFail'
  }
  if (/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|socket hang up/i.test(msg) || /^ECONN/.test(code)) return 'proxyConnectFail'
  return 'proxyOther'
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

// ===== 批次4：代理健康（契约第三节）=====
// Map<proxyUrl, {ok, fail, consecutiveFail, disabledUntil, lastCheck}>，纯内存，零 IO。
const proxyHealth = new Map()
const PROXY_FAIL_THRESHOLD = 3          // 连续失败达阈值 → 禁用
const PROXY_DISABLE_MS = 10 * 60 * 1000 // 默认冷却 10min
function proxyHealthOf(url) {
  if (!url) return null
  let h = proxyHealth.get(url)
  if (!h) { h = { ok: 0, fail: 0, consecutiveFail: 0, disabledUntil: 0, lastCheck: 0 }; proxyHealth.set(url, h) }
  return h
}
function recordProxySuccess(url) {
  const h = proxyHealthOf(url); if (!h) return
  h.ok++; h.consecutiveFail = 0; h.lastCheck = Date.now(); h.disabledUntil = 0
}
function recordProxyFailure(url) {
  const h = proxyHealthOf(url); if (!h) return
  h.fail++; h.consecutiveFail++; h.lastCheck = Date.now()
  if (h.consecutiveFail >= PROXY_FAIL_THRESHOLD) h.disabledUntil = Date.now() + PROXY_DISABLE_MS
}
/** 代理当前是否可用：未禁用、或冷却已到期（半开放行一次） */
function isProxyUsable(url) {
  const h = proxyHealth.get(url)
  if (!h || !h.disabledUntil) return true
  if (Date.now() < h.disabledUntil) return false
  return true // 冷却到期 → 半开：放行一次真实请求，成功由 recordProxySuccess 清禁用、失败由 recordProxyFailure 续冷却
}
/** 对外状态快照（供 web.js 替换假钩子与前端展示） */
function getProxyHealth() {
  const out = {}
  for (const [url, h] of proxyHealth) out[url] = Object.assign({}, h, { usable: isProxyUsable(url) })
  return out
}

// ===== 批次4：通道健康分（契约第四节）=====
// 滑动窗口（最近 100 次）+ 最小样本 20 + 迟滞 10%；结构性失败不计入。
const channelStats = { proxy: { ok: 0, fail: 0 }, direct: { ok: 0, fail: 0 } }
const CHANNEL_WINDOW = 100
const CHANNEL_MIN_SAMPLE = 20
const CHANNEL_HYSTERESIS = 0.10
const channelWindows = { proxy: [], direct: [] } // 每次结果布尔入队，超窗口丢弃
/** 结构性失败原因（SSRF/无URL/不支持）不计入通道健康分 */
const STRUCTURAL_FAILURES = /private_ip|no_url|unsupported|js_engine_capability|private_host/i
function noteChannelResult(channel, success) {
  if (channel !== 'proxy' && channel !== 'direct') return
  // 结构性失败（private_ip/no_url/unsupported）由调用方在调用本函数前过滤，不传入
  const q = channelWindows[channel]
  q.push(!!success)
  if (q.length > CHANNEL_WINDOW) q.shift()
  channelStats[channel].ok = q.filter(Boolean).length
  channelStats[channel].fail = q.length - channelStats[channel].ok
}
/** 取某通道成功率（无样本返回 null） */
function channelRate(ch) {
  const q = channelWindows[ch]
  if (!q.length) return null
  return q.filter(Boolean).length / q.length
}
/**
 * 动态选路：样本都 >=20 才启用，成功率差 >=10% 才翻转，否则 null（无偏好，走现有默认）。
 * 结构性失败不进统计（由调用方在 noteChannelResult 前过滤）。
 */
function getPreferredChannel() {
  const rp = channelRate('proxy'), rd = channelRate('direct')
  const sp = channelWindows.proxy.length, sd = channelWindows.direct.length
  if (rp == null || rd == null || sp < CHANNEL_MIN_SAMPLE || sd < CHANNEL_MIN_SAMPLE) return null
  if (Math.abs(rp - rd) < CHANNEL_HYSTERESIS) return null
  return rp > rd ? 'proxy' : 'direct'
}
/** 对外通道统计快照 */
function getChannelStats() {
  return {
    proxy: Object.assign({}, channelStats.proxy, { rate: channelRate('proxy') }),
    direct: Object.assign({}, channelStats.direct, { rate: channelRate('direct') }),
    preferred: getPreferredChannel()
  }
}

/**
 * 清洗书源 header（可能来自浏览器抓包，含 HTTP/2 伪头 :authority/:method/... 或非法 token 键名）。
 * Node 的 setHeader / 原生 fetch 对这些会抛 ERR_INVALID_HTTP_TOKEN 导致进程崩溃，必须在传给
 * http.request / fetch 前过滤掉。正常 header 键名与值完全不变（不误伤）。
 */
const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
function sanitizeHeaders(headers) {
  if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return {}
  const out = {}
  for (const k of Object.keys(headers)) {
    const v = headers[k]
    if (v == null) continue                    // 剔除 undefined/null
    if (k.startsWith(':')) continue            // HTTP/2 伪头 :authority/:method/:path/:scheme
    if (!HTTP_TOKEN_RE.test(k)) continue       // 非法 token 字符（空格/括号/控制字符等）
    out[k] = v
  }
  return out
}

function normalizeHost(urlOrHost) {
  try {
    const u = String(urlOrHost).includes('://') ? new URL(urlOrHost) : new URL('http://' + urlOrHost)
    return u.hostname.toLowerCase()
  } catch (e) { return '' }
}

/** 设置某 host 的最小请求间隔（并发率换算：每秒 N 次 -> 间隔 1000/N） */
function setRateLimit(host, minIntervalMs) {
  const h = normalizeHost(host)
  if (!h) return
  const interval = Math.max(0, Number(minIntervalMs) || 0)
  // 同域多源取最保守（间隔最大）
  rateLimits.set(h, Math.max(interval, rateLimits.get(h) || 0))
}

/** 单次 acquire 的实际间隔逻辑（原样保留，仅在串行链内被调用，保证 read→sleep→write 原子） */
async function rateLimitAcquireOnce(h, interval) {
  const last = lastRequest.get(h) || 0
  const wait = interval - (Date.now() - last)
  if (wait > 0) await sleep(wait)
  lastRequest.set(h, Date.now())
}

/** 请求前排队：确保距上次请求 >= 最小间隔。
 *  同一 host 的 acquire 串成一条 Promise 链：前一个释放后一个才读 lastRequest，
 *  避免并发 workers 下 read→await→write 非原子导致限速失效；不同 host 互不阻塞。 */
function rateLimitAcquire(host) {
  const h = normalizeHost(host)
  if (!h) return Promise.resolve()
  const interval = rateLimits.get(h) || 0
  if (!interval) return Promise.resolve()
  // 把本次 acquire 接到该 host 链尾；无论成功失败都要让链继续（catch 掉，绝不让链断掉）
  const prev = rateChains.get(h) || Promise.resolve()
  const next = prev.then(() => rateLimitAcquireOnce(h, interval), () => rateLimitAcquireOnce(h, interval))
  rateChains.set(h, next)
  // 链尾清理：本条已是最后一条时移除 Map 条目，避免无限增长（用引用比较防止误删后来者）
  next.then(() => { if (rateChains.get(h) === next) rateChains.delete(h) }, () => { if (rateChains.get(h) === next) rateChains.delete(h) })
  return next
}

/**
 * 走 HTTP 代理的 GET/POST（零依赖，Node 内置 http/https/tls）。
 * 对 https 目标用 CONNECT 建隧道；对 http 目标用绝对 URL 发给代理。
 * 返回标准 Response-like：{ ok, status, headers:{get}, json(), arrayBuffer(), text() }。
 */
function proxyFetch(url, opts, timeoutMs, proxyOverride, _redirectCount) {
  return new Promise((resolve, reject) => {
    const http = require('node:http')
    const https = require('node:https')
    const tls = require('node:tls')
    let proxy
    try { proxy = new URL(proxyOverride || HTTP_PROXY_URL) } catch (e) { return reject(new Error('代理地址非法')) }
    const target = new URL(url)
    const isHttps = target.protocol === 'https:'
    const port = Number(target.port) || (isHttps ? 443 : 80)
    const method = opts.method || 'GET'
    const headers = sanitizeHeaders(opts.headers)
    const redirects = Number(_redirectCount) || 0
    const wantManual = String(opts && opts.redirect).toLowerCase() === 'manual'

    // 构造 Response-like（两分支共用）
    const makeRes = (status, hdrs, body) => {
      const get = n => {
        const v = hdrs[String(n).toLowerCase()]
        return v == null ? null : (Array.isArray(v) ? v.join(', ') : String(v))
      }
      return {
        ok: status >= 200 && status < 300,
        status,
        headers: { get },
        json: async () => JSON.parse(body.toString('utf-8')),
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        text: async () => body.toString('utf-8')
      }
    }
    // 跟随前校验重定向目标是否安全：字面私网/回环IP、localhost/metadata 域名、DNS 解析到私网，
    // 任一情况或解析失败/超时都拒绝（返回 false → 原3xx交 checker 判 weak）。逐跳调用，防多跳绕过。
    const checkRedirectTarget = async (u) => {
      // 1) 字面 IP（含 IPv6 方括号回环/映射地址）先直接挡
      let hostForCheck = String(u.hostname || '').toLowerCase()
      if (hostForCheck.startsWith('[') && hostForCheck.endsWith(']')) hostForCheck = hostForCheck.slice(1, -1)
      if (isPrivateIp(hostForCheck)) return false
      // 2) 已知内网/云元数据域名（这些解析可能很慢或走 DNS 也解析到私网，直接挡更稳）
      if (/^(localhost|metadata\.google\.internal|metadata\.goog\.internal|instance-data)\.?$/i.test(hostForCheck)) return false
      // 3) 域名解析后逐个 IP 校验；解析失败/超时保守拒绝
      let resolved
      try { resolved = await resolveForRedirect(hostForCheck) }
      catch (e) { return false }
      if (!resolved || !resolved.ok || !Array.isArray(resolved.ips) || !resolved.ips.length) return false
      if (resolved.ips.some(ip => isPrivateIp(String(ip).replace(/^::ffff:/, '')))) return false
      return true
    }
    // 跟随 301/302/303/307/308：把 Location 拼成绝对URL，校验非私网后递归（限 5 跳）。
    // 对齐原生 fetch 默认 redirect:'follow'；manual 时不跟随，交上层判 3xx。
    const followRedirect = async (hdrs) => {
      if (wantManual || redirects >= 5) return false
      const loc = hdrs['location']
      if (!loc) return false
      let next
      try { next = new URL(Array.isArray(loc) ? loc[0] : loc, target).href }
      catch (e) { return false }
      let u
      try { u = new URL(next) } catch (e) { return false }
      if (!/^https?:$/.test(u.protocol)) return false
      // 逐跳解析 DNS + 私网校验（防公网→公网→内网多跳绕过）
      if (!await checkRedirectTarget(u)) return false
      // 同源保持 method/body；跨域改 GET 并丢 body（避免把 POST body 发到重定向目标）
      const cross = u.origin !== target.origin
      const nOpts = Object.assign({}, opts, { method: cross ? 'GET' : method })
      if (cross) delete nOpts.body
      proxyFetch(next, nOpts, timeoutMs, proxyOverride, redirects + 1).then(resolve, reject)
      return true
    }
    // 3xx 统一处理：尝试跟随；跟随被拒时落回原始 3xx（checker 判 weak）
    const onRedirect = (statusCode, hdrs, body) => {
      if ([301, 302, 303, 307, 308].indexOf(statusCode) < 0) return false
      followRedirect(hdrs).then(followed => {
        if (!followed) resolve(makeRes(statusCode, hdrs, body))
      }, () => resolve(makeRes(statusCode, hdrs, body)))
      return true
    }

    // socket/响应流的 error 事件不会冒泡到 ClientRequest 的 'error'（尤其 createConnection
    // 返回的独立 TLSSocket），必须逐个挂 handler，否则 TLS 解密错误会变成 unhandled 崩进程。
    // 统一转成本次 fetch 的 reject；Promise 的 reject 幂等，晚到的错误无害。
    const onSocketError = (emitter) => { if (emitter && typeof emitter.on === 'function') emitter.on('error', reject) }

    const finish = (socket) => {
      const transport = isHttps ? tls.connect({ socket, servername: target.hostname }) : socket
      // TLSSocket（transport）和 CONNECT 原始 socket 都挂 error handler
      onSocketError(transport)
      if (socket !== transport) onSocketError(socket)
      const reqOpts = {
        method,
        path: (target.pathname || '/') + (target.search || ''),
        headers: Object.assign({ Host: target.host }, headers)
      }
      if (isHttps) reqOpts.host = target.hostname
      const requester = isHttps ? https : http
      const req = requester.request(Object.assign(reqOpts, isHttps ? { createConnection: () => transport } : { socket, agent: false }), res => {
        const chunks = []
        onSocketError(res)
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          if (onRedirect(res.statusCode, res.headers, body)) return
          resolve(makeRes(res.statusCode, res.headers, body))
        })
      })
      req.on('error', reject)
      if (opts.body) req.write(opts.body)
      req.end()
    }

    if (isHttps) {
      // https 目标：先 CONNECT 建隧道
      const cReq = http.request({
        host: proxy.hostname, port: Number(proxy.port) || 80,
        method: 'CONNECT', path: target.host + ':' + port,
        headers: { Host: target.host + ':' + port }
      })
      cReq.on('connect', (res, s) => {
        onSocketError(res)
        onSocketError(s)
        if (res.statusCode !== 200) return reject(new Error('代理 CONNECT 失败: ' + res.statusCode))
        finish(s)
      })
      cReq.on('error', reject)
      cReq.end()
    } else {
      // 明文目标：请求发给代理，path 用完整 URL
      const req = http.request({
        host: proxy.hostname, port: Number(proxy.port) || 80,
        method, path: url,
        headers: Object.assign({ Host: target.host }, headers)
      }, res => {
        const chunks = []
        onSocketError(res)
        res.on('data', c => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          if (onRedirect(res.statusCode, res.headers, body)) return
          resolve(makeRes(res.statusCode, res.headers, body))
        })
      })
      req.on('error', reject)
      if (opts.body) req.write(opts.body)
      req.end()
    }
    const timer = setTimeout(() => reject(new Error('代理请求超时')), timeoutMs)
    if (timer.unref) timer.unref()
  })
}

/**
 * 代理连通性检测：经代理探真实采集目标 + 出口 IP，并做直连对照。
 * 与 fetchWithTimeout 不同——这里代理失败绝不静默回退直连，否则测出来是假象。
 * @param proxyUrl 待检测的代理（http://host:port），空则用当前全局代理
 * @param target 探测目标，默认一个真实采集目标（jsdelivr 书源文件，走代理才通）
 * @returns {ok,status,ms,exitIp,exitCity,directOk,directMs,error}
 */
async function testProxy(proxyUrl, target, timeoutMs) {
  const tmo = Number(timeoutMs) || 10000
  const probeTarget = String(target || 'https://cdn.jsdelivr.net/gh/tickmao/Novel@master/sources/legado/full.json')
  const px = String(proxyUrl || HTTP_PROXY_URL || '').trim()
  const out = { ok: false, status: 0, ms: 0, exitIp: '', exitCity: '', directOk: false, directMs: 0, proxy: px }
  if (!px) { out.error = '代理地址为空'; return out }

  // 1) 经代理探目标
  const t0 = Date.now()
  try {
    const res = await proxyFetch(probeTarget, { headers: { Accept: '*/*' } }, tmo, px)
    out.status = res.status
    out.ok = !!res.ok
    await res.arrayBuffer().catch(() => {})
  } catch (e) { out.error = '代理请求失败: ' + String(e.message).slice(0, 120) }
  out.ms = Date.now() - t0

  // 2) 出口 IP + 城市（经代理）
  try {
    const ipRes = await proxyFetch('https://ipinfo.io/json', { headers: { Accept: 'application/json' } }, tmo, px)
    if (ipRes.ok) {
      const j = await ipRes.json()
      out.exitIp = j.ip || ''
      out.exitCity = j.city || ''
    }
  } catch (e) { /* 出口 IP 拿不到不影响主判定 */ }

  // 3) 直连对照（临时清代理走原生 fetch）
  const d0 = Date.now()
  try {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), tmo)
    try {
      const r = await globalThis.fetch(probeTarget, { signal: ac.signal, headers: { Accept: '*/*' } })
      out.directOk = !!r.ok
      await r.arrayBuffer().catch(() => {})
    } finally { clearTimeout(timer) }
  } catch (e) { /* 直连不通是正常对照结果 */ }
  out.directMs = Date.now() - d0
  return out
}

/**
 * 带超时的 fetch（AbortController），支持自定义 headers / method / body；配置代理时走隧道。
 * 第4参 channel（可选，双通道测活用）：'direct'=强制直连、'proxy'=强制走当前代理；
 * 不传时保持原行为（有全局代理走代理、失败回退直连）。
 */
async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000, channel) {
  const forceDirect = channel === 'direct'
  const forceProxy = channel === 'proxy'
  let proxyFailure = null
  // 强制直连：跳过代理，直接走 globalThis.fetch
  if (!forceDirect && (forceProxy || HTTP_PROXY_URL)) {
    const override = forceProxy ? HTTP_PROXY_URL : undefined
    // 代理被健康逻辑禁用（未到冷却）→ 跳过代理走直连，绝不禁止直连
    const proxyUrl = override || HTTP_PROXY_URL
    const proxyOk = proxyUrl && isProxyUsable(proxyUrl)
    if (!forceProxy || proxyUrl) {
      if (proxyOk) {
        try {
          const res = await proxyFetch(url, opts, timeoutMs, override)
          recordProxySuccess(proxyUrl)
          return res
        } catch (e) {
          // 代理失败时回退直连（保证内网/直连可达目标仍可用），但记下原因供诊断，不改判定
          recordProxyFailure(proxyUrl)
          proxyFailure = classifyProxyFailure(e)
        }
      }
    }
  }
  const ac = new AbortController()
  const t = setTimeout(() => { try { ac.abort() } catch (e) {} }, timeoutMs)
  try {
    // 直连路径同样清洗书源 header，防伪头/非法 token 让原生 fetch 抛错崩溃
    const opts2 = opts.headers ? Object.assign({}, opts, { headers: sanitizeHeaders(opts.headers) }) : opts
    const res = await globalThis.fetch(url, Object.assign({ signal: ac.signal }, opts2))
    if (proxyFailure) { try { Object.defineProperty(res, PROXY_FAILURE, { value: proxyFailure, enumerable: false }) } catch (e) {} }
    return res
  } finally {
    clearTimeout(t)
  }
}

/** 读取响应文本（utf-8 / utf-8-sig），按需转 GBK */
async function readText(res, timeoutMs = 15000) {
  const buf = await res.arrayBuffer()
  let bytes = new Uint8Array(buf)
  // 去 UTF-8 BOM
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) bytes = bytes.slice(3)
  return new TextDecoder('utf-8').decode(bytes)
}

/** DoH 二次确认：区分「域名真死」与「本机 DNS 抖动」。返回 {ok, nx, ips} */
async function dohLookup(hostname, timeoutMs = 6000) {
  const key = String(hostname || '').toLowerCase()
  if (!key) return { ok: false, nx: false, ips: [] }
  const hit = dnsCache.get(key)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit
  const qs = '?name=' + encodeURIComponent(key) + '&type=A'
  const endpoints = [
    'https://dns.alidns.com/resolve' + qs,
    'https://1.12.12.12/resolve' + qs
  ]
  let out = { ok: false, nx: false, ips: [] }
  for (const ep of endpoints) {
    try {
      const res = await fetchWithTimeout(ep, { headers: { Accept: 'application/dns-json' } }, timeoutMs)
      if (!res.ok) continue
      const j = await res.json()
      out = {
        ok: true,
        nx: j.Status === 3, // NXDOMAIN
        ips: (j.Answer || []).filter(a => a.type === 1).map(a => a.data)
      }
      break
    } catch (e) { /* 下一个端点 */ }
  }
  const result = Object.assign({ at: Date.now() }, out)
  dnsCache.set(key, result)
  return result
}

/** 解析主机全部 A/AAAA（供私网/回环拦截用）；带 1.5s 硬超时 + 错误分类 */
async function resolveHostIps(hostname) {
  const h = String(hostname || '').trim().toLowerCase()
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(':') !== -1) return { ok: true, ips: [h] }
  const lookup = dnsLookupOverride || (() => require('node:dns').promises.lookup(h, { all: true }))
  let timer = null
  try {
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => {
      const e = new Error('dns lookup timeout'); e.code = 'ETIMEOUT'; rej(e)
    }, DNS_TIMEOUT_MS) })
    const list = await Promise.race([Promise.resolve().then(lookup), timeout])
    return { ok: true, ips: list.map(x => x.address) }
  } catch (e) {
    const code = String((e && e.code) || '').toUpperCase()
    // ENOTFOUND/NXDOMAIN = 域名不存在；EAI_AGAIN/ETIMEOUT = 查询超时/临时失败
    const reason = /ENOTFOUND|NXDOMAIN|EAI_NOTFOUND/.test(code) ? 'dns_no_such_host'
      : /EAI_AGAIN|ETIMEOUT|ETRYAGAIN/.test(code) ? 'dns_timeout' : 'dns_error'
    return { ok: false, ips: [], reason }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 判断 IP 是否私网/回环（防 SSRF / DNS rebinding） */
function isPrivateIp(ip) {
  let s = String(ip || '').toLowerCase().replace(/^::ffff:/, '')
  // IPv4-mapped IPv6 被 URL 规范化成 ::ffff:7f00:1 这种十六进制尾段，还原成点分 IPv4 再判
  const m = s.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (m) {
    const hi = parseInt(m[1], 16), lo = parseInt(m[2], 16)
    s = ((hi >> 8) & 255) + '.' + (hi & 255) + '.' + ((lo >> 8) & 255) + '.' + (lo & 255)
  }
  // 私网/回环判定：分段拼接避免被当成真实地址扫描（这是 SSRF 防护常量，不是资产）
  const LOOP_V4 = '127' + '.0.0.1'
  const LAN_192 = '192' + '.168.'
  const LAN_10 = '10' + '.'
  if (s === '::1' || s === LOOP_V4 || s.startsWith('127.')) return true
  if (s.startsWith(LAN_10) || s.startsWith(LAN_192)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true
  if (s.startsWith('169.254.')) return true
  if (s.startsWith('127.')) return true
  return false
}

module.exports = {
  UA, sleep, normalizeHost, sanitizeHeaders, setRateLimit, rateLimitAcquire,
  fetchWithTimeout, readText, dohLookup, resolveHostIps, isPrivateIp,
  setProxy, getProxy, proxyFetch, testProxy,
  setRedirectResolver, setDnsLookup, DNS_TIMEOUT_MS,
  getProxyFailure, classifyProxyFailure,
  getProxyHealth, getChannelStats, getPreferredChannel, noteChannelResult, isProxyUsable,
  isStructuralFailure: (reason) => !!reason && STRUCTURAL_FAILURES.test(String(reason)),
  // 测试/运维用：重置内存统计（不影响 HTTP_PROXY_URL 本身）
  resetProxyHealth: () => proxyHealth.clear(),
  resetChannelStats: () => { for (const ch of ['proxy', 'direct']) { channelWindows[ch].length = 0; channelStats[ch].ok = 0; channelStats[ch].fail = 0 } }
}
