'use strict'
/**
 * 分层测活引擎（调研修订版，对齐社区成熟做法）。核心原则：
 *  1) 低频串行、per-domain 限速、抖动，防风控；
 *  2) 分层状态：ok/weak/blocked/dead/invalid/uncheckable + js_error/needs_interaction/unsupported；
 *     「测不了」单独分类，绝不误判成 dead；
 *  3) 静态列表命中只标 static_suspect、不改 ok（抄 lichtcui）；
 *  4) 网络类瞬时失败不推翻已验证结论，按 1/6/24/72/168h 退避（抄 tickmao）；
 *  5) DoH 只作 dead 复核佐证，不作为最终状态依据；
 *  6) 版本/revision 防旧结果覆盖新规则（语义指纹，不随代码改动乱升）；
 *  7) 证据落 jsonl 可复核。
 */

const net = require('./net')
const { sanitizeDetail } = require('./privacy')
const rule = require('./ruleEngine')
const { isPureJsSearchUrl } = require('./ruleEngine')
const sand = require('../sandbox/sand')
const { runShadowJs } = require('./shadowJs')
const store = require('./store')
const { pushLog } = require('./log')

/** 状态优先级（数值越大越可靠，用于"轻失败不推翻已验证结论"判断） */
const STATUS_RANK = {
  unsupported: 0, js_error: 0, needs_interaction: 0, uncheckable: 0,
  invalid: 1, dead: 2, blocked: 3, weak: 4, ok: 5
}
/** 已验证过的状态（轻失败不推翻这些） */
const VERIFIED = new Set(['ok', 'weak'])
/** 影子模式针对的"测不了"状态（主判定不动，仅触发影子对照） */
const UNVERIFIABLE = new Set(['unsupported', 'js_error', 'needs_interaction', 'uncheckable'])
/** 网络类失败退避阶梯（小时）——抄 tickmao COOL_DOWN_HOURS */
const COOL_DOWN_HOURS = [1, 6, 24, 72, 168]
/** 网络类瞬时失败（"站点面前的天气"，不应直接判死） */
const TRANSIENT_PATTERN = /abort|timeout|network|ECONN|socket|TLS|certificate|连接|超时/i

function jitter(base, maxMs) {
  return base + (maxMs ? Math.floor(Math.random() * maxMs) : 0)
}

function backoffHours(failCount) {
  const i = Math.min(Math.max(0, (failCount || 1) - 1), COOL_DOWN_HOURS.length - 1)
  return COOL_DOWN_HOURS[i]
}

/**
 * 失败原因细粒度分类（方案 Top2）。输入是异常 message / HTTP 状态 / 页面片段，
 * 输出稳定枚举 reason，写进 evidence.failureReason 与 detail，便于发布/审计分组，不改 STATUS_RANK 语义。
 */
function classifyFailure(input = {}) {
  const { err, httpStatus, page } = input
  const msg = String(err && err.message || err || '').toLowerCase()
  if (msg) {
    if (/certificate|self.signed|unable to verify|ssl|tls/.test(msg)) return 'tls'
    if (/enotfound|eai_again|getaddrinfo|dns|nxdomain/.test(msg)) return 'dns'
    if (/abort|timeout|etimedout|timed out/.test(msg)) return 'timeout'
    if (/econnrefused|econnreset|socket|network|ehostunreach|enetunreach/.test(msg)) return 'network'
  }
  if (httpStatus != null) {
    const n = Number(httpStatus)
    if (n === 401 || n === 403 || n === 429) return 'anti_bot'
    if (n >= 400 && n < 500) return 'http_4xx'
    if (n >= 500) return 'http_5xx'
  }
  const p = String(page || '')
  if (/captcha|验证码|access denied|just a moment|checking your browser|cloudflare/i.test(p)) return 'anti_bot'
  return ''
}

/** 把 reason 附到 detail（不重复堆叠），供 failDetail/日志统一读取 */
function withReason(detail, reason) {
  return reason ? String(detail || '') + '（' + reason + '）' : String(detail || '')
}

/** 4xx 响应头指纹：只取安全字段；set-cookie 只留 cookie 名（去值），全部脱敏，避免写凭据 */
function headerFingerprint(res) {
  const out = {}
  const names = ['server', 'cf-ray', 'set-cookie', 'content-type', 'x-frame-options']
  for (const n of names) {
    let v = ''
    try { v = res && res.headers && res.headers.get ? String(res.headers.get(n) || '') : '' } catch (e) { continue }
    if (!v) continue
    if (n === 'set-cookie') {
      // 只留 cookie 名，丢掉 =值 及属性
      const namesOnly = v.split(/[,;]/).map(x => x.split('=')[0].trim()).filter(Boolean).slice(0, 5)
      out[n] = sanitizeDetail(namesOnly.join(','))
    } else {
      out[n] = sanitizeDetail(v.slice(0, 120))
    }
  }
  return out
}

/**
 * JS 源域名兜底（方案 Top1，抄 Legado isDomainReachable + iatneh 合并规则）：
 *  1) node:net 裸 TCP 连 host:port（2s），判站点活着；
 *  2) 用书源 header 请求一次 searchUrl，200 且响应非空 → 判站点活着；
 * 两者任一成立 → 返回 weak（站点活着、引擎测不了、保留发布），否则 undefined（判死/unsupported）。
 * 全程 try/catch 吞掉，绝不因兜底失败影响主流程；无 npm 依赖。
 */
async function jsDomainFallback(source, cfg, host, url) {
  const siteUrl = String((source && source.bookSourceUrl) || url || '')
  let H = String(host || '').toLowerCase()
  // 纯 JS 源 searchUrl 不是 URL：兜底探测站点域名，从 bookSourceUrl 推导 host
  if (!H && siteUrl) {
    try { H = new URL(siteUrl.includes('://') ? siteUrl : 'https://' + siteUrl).hostname.toLowerCase() } catch (e) {}
  }
  if (!H) return undefined
  const isHttps = /^https:\/\//i.test(siteUrl)
  const port = /:(\d+)$/.test(H) ? Number(H.match(/:(\d+)$/)[1]) : (isHttps ? 443 : 80)
  const cleanHost = H.replace(/:\d+$/, '')
  // SSRF 复检（审核中危）：siteUrl 的 host 可能解析到私网/回环，裸 socket 直连会打到内网。
  // 仅当明确解析出私网 IP 时拒绝（返回 undefined 让主链路走正常失败，绝不判死正常公网源）；
  // DNS 解析失败/超时按保守逻辑不拦，继续现有 HTTP 探测，不引入新误伤。
  try {
    const resolved = await net.resolveHostIps(cleanHost)
    if (resolved && resolved.ok && resolved.ips && resolved.ips.some(ip => net.isPrivateIp(String(ip)))) return undefined
  } catch (e) { /* 解析异常按保守逻辑继续 */ }
  let alive = false
  try {
    const netmod = require('node:net')
    alive = await new Promise((resolve) => {
      const socket = netmod.connect({ host: cleanHost, port, timeout: 2000 })
      const done = (ok) => { try { socket.destroy() } catch (e) {} resolve(!!ok) }
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
      socket.once('timeout', () => done(false))
    })
  } catch (e) { /* socket 不可用，走 HTTP 探测 */ }

  if (!alive && /^https?:\/\//i.test(siteUrl)) {
    let headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12)' }
    try {
      const h = JSON.parse((source && source.header) || '{}')
      if (h && typeof h === 'object') headers = Object.assign(headers, h)
    } catch (e) { /* header 非法用默认 UA */ }
    try {
      const res = await net.fetchWithTimeout(siteUrl, { method: 'GET', headers, redirect: 'follow' }, Math.min(Number(cfg && cfg.timeoutMs) || 15000, 5000))
      if (res && res.status >= 200 && res.status < 400) {
        const buf = await net.readText(res, 5000)
        if (buf && buf.trim().length > 0) alive = true
      }
    } catch (e) { /* HTTP 探测失败则判站点不可达 */ }
  }
  if (!alive) return undefined
  return {
    status: 'weak',
    detail: '纯 JS 源：域名可达但引擎无法执行 JS，站点存活待人工校验',
    evidence: { failureReason: 'js_engine_capability', jsPure: true, domainReachable: true }
  }
}

/**
 * 快扫阶段（方案 Top5 第5条）：域名层 socket 可达探测，抄 Legado isDomainReachable 的 2s/1.6s。
 * 设计铁律——快扫只做「域名不可达」的硬判，绝不因 HTTP 异常一刀切判死：
 *  - socket 通 → 直接放行，进完整链路；
 *  - socket 不通 → 走一次带书源 header 的 HTTP GET 兜底（代理环境 socket 常被拦）；
 *  - 仅「明确不可达」（DNS 失败 / 连接拒绝）才硬判失败并给 failureReason；
 *  - 超时、403/429/5xx、挑战页等【一律放行】进完整链路按既有分类处理，不误伤。
 * 8s 硬截止：整体用 Promise.race 限时，超时即放行（宁可慢判，不可误杀）。
 * deps 是可注入的网络 seam（单测用它 mock，不真联网）：{ connect, fetchWithTimeout, readText, getProxy, isPrivateIp }。
 */
function depsFrom(deps) {
  const d = deps || {}
  return {
    connect: d.connect,
    __connectInjected: typeof d.connect === 'function',
    fetchWithTimeout: d.fetchWithTimeout || net.fetchWithTimeout,
    readText: d.readText || net.readText,
    getProxy: d.getProxy || net.getProxy,
    isPrivateIp: d.isPrivateIp || net.isPrivateIp
  }
}

/**
 * 单次裸 TCP 探测；返回 {ok, hard} —— hard=true 表示明确不可达（DNS失败/连接拒绝），
 * timeout 不算 hard（可能只是被限速/代理拦），交给 HTTP 兜底或完整链路。
 */
async function tcpProbe(host, port, timeoutMs, d) {
  const reason = await (typeof d.connect === 'function' && d.__connectInjected
    ? d.connect(host, port, timeoutMs)
    : new Promise((resolve) => {
      let settled = false
      const done = (r) => { if (!settled) { settled = true; resolve(r) } }
      try {
        const netmod = require('node:net')
        const socket = netmod.connect({ host, port, timeout: timeoutMs })
        socket.once('connect', () => { try { socket.destroy() } catch (e) {} done({ ok: true, reason: '' }) })
        socket.once('error', (e) => { try { socket.destroy() } catch (x) {} done({ ok: false, reason: String(e && e.code || e.message || '') }) })
        socket.once('timeout', () => { try { socket.destroy() } catch (x) {} done({ ok: false, reason: 'timeout' }) })
      } catch (e) { done({ ok: false, reason: String(e && e.code || e.message || '') }) }
    }))
  const hard = /ENOTFOUND|EAI_AGAIN|EADDRNOTAVAIL|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED/i.test(reason.reason)
  return { ok: reason.ok, hard, reason: reason.reason }
}

/**
 * 快扫主函数。返回 null=放行进完整链路；非 null=硬失败结果（含 status/evidence.failureReason）。
 * host/port 由调用方从 searchUrl 或 bookSourceUrl 解析好传入。
 */
async function fastScan(host, port, source, cfg, deps) {
  const d = depsFrom(deps)
  const socketMs = Math.min(2000, Math.max(200, Number(cfg && cfg.fastScanSocketMs) || 2000))
  const hardMs = Math.min(8000, Math.max(socketMs + 100, Number(cfg && cfg.fastScanTimeoutMs) || 8000))
  const deadline = Date.now() + hardMs

  const run = async () => {
    // 私网/回环直接拒绝（SSRF 防护口径与 doSearch 一致）
    if (d.isPrivateIp(host)) return { status: 'blocked', detail: '快扫：目标解析到私网/回环，拒绝', evidence: { failureReason: 'private_host', stage: 'fast_scan' } }

    let probe = await tcpProbe(host, port, socketMs, d)
    if (probe.ok) return null // socket 通 → 域名活，放行

    // socket 不通：若为明确不可达先记下；HTTP 兜底（代理环境 socket 常被拦）
    // 明确不可达细分：DNS 类 → dns，连接拒绝/路由不可达 → network
    const hardReason = probe.hard ? (/ENOTFOUND|EAI_AGAIN|NXDOMAIN|getaddrinfo/i.test(probe.reason) ? 'dns' : 'network') : ''
    if (probe.reason === 'timeout') return null // 超时不算硬失败，放行（可能被限速/代理拦）

    const proxy = d.getProxy()
    if (proxy) {
      // 代理环境：net.fetchWithTimeout 已按全局代理自动走隧道，无需改全局状态（workers 并发下避免竞态）。
      // 仅明确不可达(DNS/连接拒绝)才硬判；拿到任何 HTTP 响应(含4xx/5xx)都算域名活 → 放行给完整链路分类。
      const url = (source && (source.bookSourceUrl || source.searchUrl)) || ''
      const r = await httpAlive(url, source, Math.min(3000, Math.max(100, deadline - Date.now())), d)
      if (r === 'alive') return null
      if (r === 'hard') return { status: 'dead', transient: true, detail: withReason('快扫：域名不可达（HTTP 兜底）', hardReason || 'dns'), evidence: { failureReason: hardReason || 'dns', stage: 'fast_scan' } }
      return null // timeout / http 异常 / 无 URL → 放行
    }
    if (hardReason) {
      // 非代理环境：socket 失败可能是「主页端口≠搜索端口」造成的误杀（如主页443拒绝、搜索走8080）。
      // 先走一次 HTTP GET 兜底，探测 searchUrl/exploreUrl 的实际可达性：
      //   alive(含403/429/5xx) → 域名活着，放行给完整链路按既有分类处理；
      //   unknown(超时/无合法URL) → 无法确认不可达，同样放行，绝不误杀；
      //   只有 HTTP 兜底也明确不可达(hard) → 才判 dead。
      const src = source || {}
      const probeUrl = [src.searchUrl, src.exploreUrl, src.bookSourceUrl]
        .find(u => /^https?:\/\//i.test(String(u || ''))) || ''
      const r = await httpAlive(probeUrl, src, Math.min(3000, Math.max(100, deadline - Date.now())), d)
      if (r === 'hard') {
        return { status: 'dead', transient: true, detail: withReason('快扫：域名不可达（socket+HTTP 兜底均失败）', hardReason), evidence: { failureReason: hardReason, stage: 'fast_scan' } }
      }
      return null // alive / unknown → 放行，不误杀
    }
    return null
  }

  let timer
  try {
    return await Promise.race([
      run(),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), hardMs) }) // 硬截止超时 → 放行
    ])
  } catch (e) { return null } // 快扫自身异常一律放行，绝不误伤
  finally { if (timer) clearTimeout(timer) }
}

/** HTTP 兜底探测的细化：alive=拿到明确响应(含HTTP异常，放行)；hard=明确DNS/连接失败；其它放行 */
async function httpAlive(url, source, tmo, d) {
  if (!/^https?:\/\//i.test(String(url || ''))) return 'unknown'
  let headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12)' }
  try {
    const h = JSON.parse((source && source.header) || '{}')
    if (h && typeof h === 'object') headers = Object.assign(headers, h)
  } catch (e) { /* header 非法用默认 UA */ }
  try {
    const res = await d.fetchWithTimeout(url, { method: 'GET', headers, redirect: 'follow' }, tmo)
    if (res) {
      // 任何 HTTP 响应（含 4xx/5xx/挑战页）都说明域名可达 → 放行给完整链路分类
      if (d.readText) { try { await d.readText(res, tmo) } catch (e) {} }
      return 'alive'
    }
    return 'unknown'
  } catch (e) {
    const msg = String(e && e.message || e || '')
    if (/ENOTFOUND|getaddrinfo|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED/i.test(msg)) return 'hard'
    return 'unknown' // timeout / 其它 → 放行
  }
}

/**
 * 更新一条源的健康状态。
 * - 版本保护：结果 revision 必须等于当前规则指纹，否则丢弃。
 * - 轻失败保护：瞬时失败（transient）不推翻已验证结论，仅记录 lastFail + 退避。
 */
function applyHealth(source, result, cfg) {
  const meta = source._meta || (source._meta = {})
  const cur = meta.health || { status: 'pending', revision: '', checkedAt: 0 }
  if (result.revision && meta.sha256 && result.revision !== meta.sha256) {
    pushLog({ module: '测活', level: 'warn', msg: (source.bookSourceName || '') + ' 结果版本过期，丢弃' })
    return false
  }

  // 瞬时失败 + 之前已验证过 → 保留原状态，只记失败与退避
  if (result.transient && VERIFIED.has(cur.status)) {
    const failCount = (cur.failCount || 0) + 1
    meta.health = Object.assign({}, cur, {
      lastFailAt: result.checkedAt || Date.now(),
      failCount,
      retryAfterHours: backoffHours(failCount),
      lastFailDetail: sanitizeDetail(result.detail || '').slice(0, 200),
      protectedUntil: cur.protectedUntil
    })
    pushLog({ module: '测活', level: 'warn', msg: (source.bookSourceName || '') + ` 瞬时失败，保留 ${cur.status}，${backoffHours(failCount)}h 后重试` })
    return false
  }

  // 成功或确定性失败 → 正常写入，清失败计数
  const changed = cur.status !== result.status
  // 重要状态翻转 → 发通知（fire-and-forget，非阻塞；webhook 失败绝不影响写入）
  // 重要翻转 = ok→死态 或 任意→ok；其它翻转（如 weak→invalid）不打扰。
  if (changed) {
    const from = cur.status, to = result.status
    const IMPORTANT = (from === 'ok' && (to === 'dead' || to === 'invalid' || to === 'blocked')) || to === 'ok'
    if (IMPORTANT) {
      try {
        const notify = require('./notify')
        notify.sendNotify(cfg, {
          type: 'status_change',
          name: source && source.bookSourceName,
          url: source && source.bookSourceUrl,
          from, to,
          detail: sanitizeDetail(String(result.detail || '')).slice(0, 200)
        })
      } catch (e) { /* 通知异常绝不影响测活写入 */ }
    }
  }
  meta.health = {
    status: result.status,
    checkedAt: result.checkedAt || Date.now(),
    latencyMs: result.latencyMs || 0,
    detail: sanitizeDetail(result.detail || '').slice(0, 300),
    revision: meta.sha256 || result.revision || cur.revision,
    evidence: result.evidence || null,
    failCount: 0,
    staticSuspect: !!(result.evidence && result.evidence.staticSuspect),
    protectedUntil: cur.protectedUntil
  }
  return changed
}

/** 预检：结构有效性 + JS 源细分 + needs_interaction 收紧 + DoH 仅作 dead 复核佐证 */
async function precheck(source, cfg) {
  const url = source.bookSourceUrl || ''
  const searchUrl = String(source.searchUrl || '')
  const exploreUrl = String(source.exploreUrl || '')
  // 结构检查（对齐社区 T1）：搜索与发现全空 → invalid
  if (!searchUrl && !exploreUrl) {
    return { status: 'invalid', detail: '搜索与发现规则均为空', evidence: { failureReason: 'no_rule' }, skip: true }
  }
  // JS 源细分（方案 Top1）：只有 searchUrl 主体整体靠 JS 生成才算纯 JS；
  // 「普通 URL + 某字段含 JS」照常发请求测活，不降级。
  const searchJs = isPureJsSearchUrl(searchUrl)
  const exploreJs = isPureJsSearchUrl(exploreUrl)
  if (searchJs && !exploreUrl) {
    const fb = await jsDomainFallback(source, cfg, '', url)
    return fb || { status: 'unsupported', detail: '搜索规则为纯 JS，无可退分支且站点不可达', evidence: { failureReason: 'js_engine_capability', jsPure: true }, skip: true }
  }
  if (exploreJs && !searchUrl) {
    const fb = await jsDomainFallback(source, cfg, '', url)
    return fb || { status: 'unsupported', detail: '发现规则为纯 JS，无可退分支且站点不可达', evidence: { failureReason: 'js_engine_capability', jsPure: true }, skip: true }
  }

  // needs_interaction 收紧（方案 Top3）：loginUrl / getVerificationCode / startBrowser / webJs / webView 等
  // 是「看正文或交互才需要」的信号，不该静态一刀切判 needs_interaction。
  // 若 searchUrl 是普通可测 URL（非纯 JS），即使有这些信号也照常跑搜索测活；
  // 搜到结果判 ok（登录只影响正文），搜不到再由 doSearch 打 needs_interaction。
  const interactionSignal = !!(source.loginUrl || /needs?login|登录后阅读|购买本章/i.test(String(source.loginUi || '')) ||
    /getVerificationCode|startBrowser|webJs|webView\s*[:=]|@js:.*(?:click|slide|点击|滑动)/i.test(JSON.stringify({
      ruleSearch: source.ruleSearch, ruleBookInfo: source.ruleBookInfo, ruleContent: source.ruleContent, ruleToc: source.ruleToc
    }) || ''))
  const searchable = !!searchUrl && !searchJs

  let host
  try { host = new URL(url.includes('://') ? url : (searchUrl.split(/[,{]/)[0] || exploreUrl.split(/[,{]/)[0])).hostname }
  catch (e) { return { status: 'invalid', detail: 'URL 解析失败', skip: true } }
  if (!host) return { status: 'invalid', detail: '无有效 host', skip: true }
  if (cfg.excludeSources && cfg.excludeSources.some(x => url.includes(x))) {
    return { status: 'unsupported', detail: '按配置排除', skip: true }
  }
  // DoH 已移除：全项目无消费点，且实测该查询拖慢测活；NXDOMAIN 直接交给搜索阶段真实请求复核。
  return { status: '', host, searchJs, interactionSignal, searchable }
}

/** 搜索测活主步骤；mediaType 非文本时放宽"书名含关键词"判据（漫画/有声站书名未必含小说关键词） */
async function doSearch(source, keyword, cfg, mediaType, ctx) {
  ctx = ctx || {}
  const req = rule.buildSearchRequest(source, keyword, 1)
  if (req.isJs) {
    const fb = await jsDomainFallback(source, cfg, (ctx && ctx.host) || '', (ctx && ctx.url) || '')
    return fb || { status: 'unsupported', detail: 'searchUrl 为纯 JS，需真实引擎', evidence: { failureReason: 'js_engine_capability', jsPure: true } }
  }
  if (!req.url || !/^https?:\/\//.test(req.url)) {
    return { status: 'invalid', detail: '搜索地址无法解析', evidence: { failureReason: 'no_url' } }
  }

  // 私网拦截（防 SSRF / DNS rebinding）——区分「DNS 解析失败」与「真解析到私网」，文案/证据分开但不改判定
  let host
  try { host = new URL(req.url).hostname } catch (e) { return { status: 'invalid', detail: '请求 URL 非法' } }
  const resolved = await net.resolveHostIps(host)
  if (!resolved.ok) {
    return { status: 'blocked', detail: 'DNS 解析失败（当前网络无法解析域名）', evidence: { host, resolved, blockReason: 'dns_fail' } }
  }
  if (resolved.ips.some(net.isPrivateIp)) {
    return { status: 'blocked', detail: '目标解析到私网/回环，拒绝请求', evidence: { host, resolved, blockReason: 'private_ip' } }
  }

  await net.rateLimitAcquire(host)
  if (cfg.perDomainConcurrency) net.setRateLimit(host, 1000 / cfg.perDomainConcurrency)

  const t0 = Date.now()
  let res
  try {
    const opts = { method: req.method, headers: req.headers, redirect: 'follow' }
    if (req.body) opts.body = req.body
    res = await net.fetchWithTimeout(req.url, opts, Number(cfg.timeoutMs) || 15000, ctx.channel)
  } catch (e) {
    const reason = classifyFailure({ err: e })
    const msg = String(e.message || '')
    if (reason === 'tls') return { status: 'weak', transient: true, detail: withReason('TLS 证书异常（可能自签/过期）', reason), latencyMs: Date.now() - t0, evidence: { failureReason: reason } }
    if (reason === 'timeout') return { status: 'blocked', transient: true, detail: withReason('请求超时（可能风控/限速）', reason), latencyMs: Date.now() - t0, evidence: { failureReason: reason } }
    return { status: 'dead', transient: true, detail: '网络错误(' + reason + '): ' + msg.slice(0, 80), latencyMs: Date.now() - t0, evidence: { failureReason: reason || 'network' } }
  }
  const latencyMs = Date.now() - t0
  if (res.status === 403 || res.status === 429) return { status: 'blocked', detail: 'HTTP ' + res.status + '（反爬拦截）', latencyMs, evidence: { httpStatus: res.status, failureReason: 'anti_bot' } }
  if (res.status >= 500) return { status: 'blocked', transient: true, detail: 'HTTP ' + res.status + '（服务端错误，失败原因 http_5xx）', latencyMs, evidence: { httpStatus: res.status, failureReason: 'http_5xx' } }
  // 3xx：正常重定向已由 net 层跟随；若仍残留（manual/超跳数/无 Location），
  // 说明站点可达但引擎拿不到最终内容——不判 dead，归 weak 待人工复检，避免误杀。
  if (res.status >= 300 && res.status < 400) {
    return { status: 'weak', detail: withReason('HTTP ' + res.status + ' 重定向未跟随（站点可达，待复检）', 'redirect_unfollowed'), latencyMs, evidence: { httpStatus: res.status, failureReason: 'redirect_unfollowed' } }
  }
  if (res.status !== 200) {
    const reason = classifyFailure({ httpStatus: res.status })
    // 4xx 补采证据（阶段一，只补数据不改处置）：反爬伪装404 与真死404 要能分开。
    // 401/403/429 已在上方单独判 blocked，这里覆盖其余 4xx（400/404/422...）。
    if (res.status >= 400 && res.status < 500) {
      let body = ''
      try { body = await net.readText(res, Number(cfg.timeoutMs) || 15000) } catch (e) { /* 读不到维持原判，不崩、不改状态 */ }
      const page = String(body || '').slice(0, 4000)
      const snippet = sanitizeDetail(page.slice(0, 120))
      const headers = headerFingerprint(res)
      // 二次确认：命中挑战/反爬词 → blocked + anti_bot（仍非 ok/weak，不误当成活）
      const antiBot = /captcha|验证码|access denied|just a moment|checking your browser|cloudflare|访问频繁|请稍后/i.test(page)
      if (antiBot) {
        return { status: 'blocked', detail: withReason('HTTP ' + res.status + ' 疑似反爬', 'anti_bot'), latencyMs, evidence: { httpStatus: res.status, failureReason: 'anti_bot', snippet, headers } }
      }
      // 未命中反爬：维持 dead + http_4xx 原判，只补 snippet/headers 证据
      return { status: 'dead', detail: withReason('HTTP ' + res.status, reason), latencyMs, evidence: { httpStatus: res.status, failureReason: reason, snippet, headers } }
    }
    return { status: 'dead', detail: withReason('HTTP ' + res.status, reason), latencyMs, evidence: { httpStatus: res.status, failureReason: reason } }
  }

  let text
  try { text = await net.readText(res, Number(cfg.timeoutMs) || 15000) }
  catch (e) { return { status: 'weak', detail: '响应体读取失败', latencyMs, evidence: { failureReason: classifyFailure({ err: e }) || 'read_error' } } }

  // 反假活：返回空壳 / 挑战页 / 静态列表
  const page = text.slice(0, 4000)
  if (/captcha|验证码|access denied|just a moment|checking your browser|cloudflare/i.test(page)) {
    return { status: 'blocked', detail: '返回验证/挑战页（anti_bot）', latencyMs, evidence: { snippet: sanitizeDetail(page.slice(0, 120)), failureReason: 'anti_bot' } }
  }

  const extracted = rule.extractBookList(text, source.ruleSearch)
  if (extracted.unsupported) return { status: 'js_error', detail: '搜索结果规则含 JS/Java', evidence: { failureReason: 'js_engine_capability' } }
  // 反假活：书名须含关键词（tickmao/feyakit 口径），过滤回显关键词但给别的书。
  // 非文本源（漫画/有声/视频/文件）的书名未必含小说关键词，只要求提取到结果即可，避免误判 weak。
  const isText = !mediaType || mediaType === 'text'
  if (!extracted.items.length) {
    if (ctx.interactionSignal) {
      return { status: 'needs_interaction', detail: '搜索可达但未提取到书单（疑似需登录/交互）', latencyMs, evidence: { snippet: sanitizeDetail(page.slice(0, 120)), failureReason: 'needs_interaction' } }
    }
    return { status: 'weak', detail: '搜索成功但未提取到书单（规则可能失配）', latencyMs, evidence: { snippet: sanitizeDetail(page.slice(0, 120)), failureReason: 'empty_result' } }
  }
  if (isText) {
    const kwNorm = String(keyword || '').slice(0, 4)
    const matched = extracted.items.filter(x => !kwNorm || !x.name || x.name.includes(kwNorm) || x.intro.includes(keyword))
    if (!matched.length) {
      return { status: 'weak', detail: '结果书名均不含关键词（疑似回显假活）', latencyMs, evidence: { firstNames: extracted.items.slice(0, 2).map(x => x.name) } }
    }
    return {
      status: 'ok',
      detail: '搜索到 ' + matched.length + ' 条结果',
      latencyMs,
      books: matched.slice(0, 3),
      evidence: { httpStatus: res.status, resultCount: matched.length, firstNames: matched.slice(0, 2).map(x => x.name) }
    }
  }
  // 非文本源：轻量校验——提取到结果即算活
  return {
    status: 'ok',
    detail: `[${mediaType}] 搜索到 ${extracted.items.length} 条结果`,
    latencyMs,
    books: extracted.items.slice(0, 3),
    evidence: { httpStatus: res.status, resultCount: extracted.items.length, mediaType }
  }
}

/**
 * 双通道测活（方案A）：判断某次失败是否值得"换条通道再试一次"。
 * 只有网络类失败（换通道可能就好了）才复测；结构性失败（no_url/js引擎/私网等）换通道也没用，排除。
 */
const SWITCHABLE_REASONS = new Set([
  'network', 'timeout', 'dns', 'tls', 'anti_bot', 'http_4xx', 'http_5xx', 'redirect_unfollowed', ''
])
// flaky 复检：仅网络类失败（超时/fetch failed/ECONN/ENOTFOUND/socket/network/aborted）值得隔几秒同通道再测一次。
// 与双通道的区别：双通道=换出口重试（成功直接判 ok）；flaky=同通道延时重试（成功只标"疑似可用"，不直接判 ok）。
// 规则类失败（anti_bot/http_4xx/http_5xx/redirect）不入此列，避免规则失配反复重试。
const FLAKY_REASONS = new Set(['network', 'timeout', 'dns', 'tls'])
function isFlakyCandidate(r) {
  if (!r || (r.status !== 'dead' && r.status !== 'blocked')) return false
  const reason = (r.evidence && r.evidence.failureReason) || ''
  if (r.evidence && r.evidence.blockReason === 'private_ip') return false
  return FLAKY_REASONS.has(reason)
}
function isSwitchableFailure(r) {
  if (!r || (r.status !== 'dead' && r.status !== 'blocked')) return false
  const reason = (r.evidence && r.evidence.failureReason) || ''
  // 结构性失败换通道也没用
  if (reason === 'no_url' || reason === 'js_engine_capability' || reason === 'private_host') return false
  // DNS 解析失败(net层判 blocked/dns_fail)——换出口 DNS 可能不同，值得试；私网拦截不试
  if (r.evidence && r.evidence.blockReason === 'private_ip') return false
  return SWITCHABLE_REASONS.has(reason)
}

/**
 * 静态列表探测（对齐 lichtcui）：用冷门词 zzzzz 再搜一次，
 * 若结果 URL 集合与首选词 Jaccard≥0.9 → 标 static_suspect，但【不改 ok 状态】。
 * 返回 {staticSuspect:boolean, overlap:number} 供 evidence 使用。
 */
function detectStaticList(primaryBooks, probeBooks, cfg) {
  if (!cfg.staticListCheck || !primaryBooks || !probeBooks) return { staticSuspect: false, overlap: 0 }
  const urlsOf = arr => new Set((arr || []).map(b => b.bookUrl).filter(Boolean))
  const a = urlsOf(primaryBooks), b = urlsOf(probeBooks)
  if (!a.size || !b.size) return { staticSuspect: false, overlap: 0 }
  let inter = 0
  for (const u of a) if (b.has(u)) inter++
  const overlap = inter / (a.size + b.size - inter)
  return { staticSuspect: overlap >= 0.9, overlap: Number(overlap.toFixed(3)) }
}

/**
 * 正文质量判定（纯函数，判据抄 WinsPan/reader-source-hub checker/quality.mjs）。
 * 返回 '' 表示通过，否则返回稳定 reason 码（写进 evidence.failureReason）：
 *   content_empty / content_garbled / content_font_obfuscated / content_blocked
 *   / content_too_short / content_low_cjk
 * 铁律：这只是「质量不足 → 降级为 weak」，绝不用来判 dead。
 */
function contentProblem(text, minChars = 300) {
  const stripped = String(text == null ? '' : text).replace(/\s+/g, '')
  if (!stripped) return 'content_empty'
  // 乱码：典型「锟斤拷」或 3 个以上替换符 �
  if (stripped.includes('锟斤拷')) return 'content_garbled'
  const repl = stripped.split('\uFFFD').length - 1
  if (repl >= 3) return 'content_garbled'
  // 字体混淆：私用区字符（U+E000–U+F8FF）占比 > 1%
  const pua = stripped.split('').filter(ch => { const c = ch.charCodeAt(0); return c >= 0xE000 && c <= 0xF8FF }).length
  if (pua / stripped.length > 0.01) return 'content_font_obfuscated'
  // 短文本 + 命中拦截词 → 疑似锁章/拦截页（长文里出现 VIP 等字样不误判）
  // 拦截词用「空白折叠成单空格」的文本匹配，避免 "Just a moment" 这类带空格词因去空白后失配
  const spaced = String(text == null ? '' : text).replace(/\s+/g, ' ')
  const BLOCK_RE = /请先登录|VIP|订阅本章|购买本章|充值|余额不足|付费章节|正在手打|内容更新中|请稍后|请刷新|防采集|访问频繁|验证码|Just a moment|Cloudflare|Access Denied|403 Forbidden|404 Not Found/i
  if (stripped.length < 1000 && BLOCK_RE.test(spaced)) return 'content_blocked'
  const min = Number(minChars) > 0 ? Number(minChars) : 300
  if (stripped.length < min) return 'content_too_short'
  // 去标点/符号/数字后，CJK 汉字占比 < 50% → 中文比例过低
  const core = stripped.replace(/[\p{P}\p{S}\d]/gu, '')
  const cjk = core.split('').filter(ch => { const c = ch.charCodeAt(0); return (c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF) }).length
  if (!core.length || cjk / core.length < 0.5) return 'content_low_cjk'
  return ''
}

/**
 * 目录质量判定（纯函数）。返回 '' 通过，或 toc_empty / toc_too_short / toc_url_duplicate / toc_title_duplicate。
 * chapters 每项可为字符串（标题）或对象 {title|name|chapterName, url|chapterUrl|href}。
 * 门槛按「有效值条数」算，避免个别条目缺字段造成误报。
 */
function tocProblem(chapters, minCount = 10) {
  const list = Array.isArray(chapters) ? chapters : []
  if (!list.length) return 'toc_empty'
  const min = Number(minCount) > 0 ? Number(minCount) : 10
  if (list.length < min) return 'toc_too_short'
  const urls = list.map(c => (c && typeof c === 'object') ? String(c.url || c.chapterUrl || c.href || '') : '')
    .map(s => s.trim()).filter(Boolean)
  if (urls.length && new Set(urls).size < urls.length * 0.9) return 'toc_url_duplicate'
  const titles = list.map(c => (c && typeof c === 'object')
    ? String(c.title || c.name || c.chapterName || '')
    : String(c == null ? '' : c)).map(s => s.trim()).filter(Boolean)
  if (titles.length && new Set(titles).size < titles.length * 0.7) return 'toc_title_duplicate'
  return ''
}

/**
 * 三章正文互斥判定（纯函数）：去空白后取前 200 字，任意两份相同即 false。
 * 防「所有章节都返回同一段公共内容」的假活。少于 2 份时无从比较，返回 true。
 */
function distinctContents(texts) {
  const list = Array.isArray(texts) ? texts : []
  const heads = list.map(t => String(t == null ? '' : t).replace(/\s+/g, '').slice(0, 200))
  if (heads.length < 2) return true
  return new Set(heads).size === heads.length
}

/** 相对章节链接转绝对（只保留 http/https），解析失败的丢弃 */
function absolutizeUrls(list, base) {
  const out = []
  for (const raw of list || []) {
    let u = String(raw || '').trim()
    if (!u) continue
    if (/^\/\//.test(u)) u = 'https:' + u
    try { u = new URL(u, base).href } catch (e) { continue }
    if (/^https?:\/\//i.test(u)) out.push(u)
  }
  return out
}

/**
 * 章节 URL 抽取（按 ruleEngine 现有能力，能取多少取多少，取不到返回 []）。
 *  - JSON 源：chapterList 返回对象数组时取其 url 字段；
 *  - HTML 源：借 ruleEngine 的 cssSelect 属性分支，用「chapterList 选择器 + @href」取 href 列表。
 */
function extractChapterUrls(detailText, tocRule, chapters, baseUrl) {
  if (Array.isArray(chapters) && chapters.some(c => c && typeof c === 'object')) {
    const fromObj = []
    for (const c of chapters) {
      const u = c && (c.url || c.chapterUrl || c.href || '')
      if (u) fromObj.push(String(u))
    }
    if (fromObj.length) return absolutizeUrls(fromObj, baseUrl)
  }
  const listExpr = String(tocRule.chapterList || tocRule.bookList || tocRule.chapterListCss || '').trim()
  if (!listExpr) return []
  const urlRule = String(tocRule.chapterUrl || '').trim()
  const attr = /^@[A-Za-z][\w-]*$/.test(urlRule) ? urlRule : '@href'
  let v
  try { v = rule.applyRule(detailText, listExpr + attr) } catch (e) { v = undefined }
  if (!v || v.__unsupported) return []
  const arr = (Array.isArray(v) ? v : [v])
    .map(x => String(x == null ? '' : x).trim())
    .filter(x => x && !/^(javascript:|#)/i.test(x))
  return arr.length ? absolutizeUrls(arr, baseUrl) : []
}

/** 全链路：对第一本书做 详情→目录→三章正文 验证（正文质量不过只降 weak，绝不判 dead） */
async function fullChainCheck(source, firstBook, cfg) {
  if (!firstBook || !firstBook.bookUrl) return { status: 'weak', detail: '无 bookUrl，跳过全链路' }
  let url = firstBook.bookUrl
  try {
    if (!/^https?:\/\//.test(url)) {
      const base = new URL(source.bookSourceUrl)
      url = new URL(url, base).href
    }
  } catch (e) { return { status: 'weak', detail: '详情 URL 拼接失败' } }

  const steps = []
  const rules = source.ruleBookInfo || {}
  const tocRule = source.ruleToc || {}
  const contentRule = source.ruleContent || {}
  const tmo = Number(cfg && cfg.timeoutMs) || 15000
  const UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12)' }

  // 详情（简化：只做可达性 + 规则提取尝试）
  let detailText
  try {
    let host = new URL(url).hostname
    const resolved = await net.resolveHostIps(host)
    if (resolved.ok && resolved.ips.some(net.isPrivateIp)) return { status: 'blocked', detail: '详情目标私网，拒绝' }
    await net.rateLimitAcquire(host)
    const res = await net.fetchWithTimeout(url, { headers: UA }, tmo)
    if (!res.ok) return { status: 'weak', detail: '详情 HTTP ' + res.status, steps }
    detailText = await net.readText(res, tmo)
    steps.push({ step: 'detail', ok: true, len: detailText.length })
  } catch (e) { return { status: 'weak', detail: '详情失败: ' + String(e.message).slice(0, 60), steps } }

  // 目录章节数（原有 tocMinChapters 门槛逻辑保留）
  const chapterRules = tocRule.chapterList || tocRule.bookList || tocRule.chapterListCss || ''
  const chapters = rule.applyRule(detailText, chapterRules)
  const chaptersArr = Array.isArray(chapters) ? chapters : (chapters ? [chapters] : [])
  const chapterCount = chaptersArr.length
  const need = Number(cfg.tocMinChapters) || 10
  if (chapterCount < need) {
    return { status: 'weak', detail: `目录仅 ${chapterCount} 章（<${need}，未达全链路门槛）`, steps: steps.concat([{ step: 'toc', count: chapterCount }]) }
  }

  // 章节 URL：按 ruleEngine 现有能力取，取不到不判死（只 weak）
  const chapterUrls = extractChapterUrls(detailText, tocRule, chaptersArr, url)

  // 目录质量（额外）：URL/标题大量重复 → weak（reason: toc_duplicate）
  const tocItems = chaptersArr.map((c, i) => (c && typeof c === 'object')
    ? { title: c.title || c.name || c.chapterName || '', url: c.url || c.chapterUrl || c.href || chapterUrls[i] || '' }
    : { title: String(c == null ? '' : c), url: chapterUrls[i] || '' })
  const tocProb = tocProblem(tocItems, need)
  if (tocProb === 'toc_url_duplicate' || tocProb === 'toc_title_duplicate') {
    return {
      status: 'weak',
      detail: sanitizeDetail(`目录质量不足：${tocProb === 'toc_url_duplicate' ? '章节地址大量重复' : '章节标题大量重复'}（共 ${chapterCount} 章）`),
      evidence: { failureReason: 'toc_duplicate', tocProblem: tocProb, chapterCount },
      steps: steps.concat([{ step: 'toc', ok: false, count: chapterCount, tocProblem: tocProb }])
    }
  }
  steps.push({ step: 'toc', ok: true, count: chapterCount })

  if (!chapterUrls.length) {
    return { status: 'weak', detail: '取不到章节链接，正文无法校验', evidence: { failureReason: 'content_no_chapter_url', chapterCount }, steps }
  }

  // 正文规则（ruleContent.content；也兼容 ruleContent 直接是字符串）
  const contentExpr = typeof source.ruleContent === 'string'
    ? source.ruleContent
    : String((contentRule && contentRule.content) || '')
  if (!contentExpr) {
    return { status: 'weak', detail: '书源缺正文规则，正文无法校验', evidence: { failureReason: 'content_no_rule', chapterCount }, steps }
  }

  // 三章抽样：首章 / 中间章 / 末章（索引去重），每章最多一次请求，整段受一个 timeoutMs 约束
  const idxs = []
  const pushIdx = i => { if (i >= 0 && i < chapterUrls.length && !idxs.includes(i)) idxs.push(i) }
  pushIdx(0); pushIdx(Math.floor(chapterUrls.length / 2)); pushIdx(chapterUrls.length - 1)

  const minChars = Number(cfg && cfg.contentMinChars) || 300
  const deadline = Date.now() + Math.max(1000, tmo)
  const texts = []
  let failure = null

  try {
    for (const idx of idxs) {
      const chapUrl = chapterUrls[idx]
      const remain = deadline - Date.now()
      if (remain <= 200) { failure = failure || { code: 'content_fetch_failed', detail: '正文校验超时' }; break }
      let host
      try { host = new URL(chapUrl).hostname } catch (e) { continue }
      const resolved = await net.resolveHostIps(host)
      if (resolved.ok && resolved.ips.some(net.isPrivateIp)) {
        failure = failure || { code: 'content_fetch_failed', detail: '章节目标私网，跳过' }
        continue
      }
      await net.rateLimitAcquire(host)
      let res
      try { res = await net.fetchWithTimeout(chapUrl, { headers: UA }, Math.min(tmo, remain)) }
      catch (e) { failure = failure || { code: 'content_fetch_failed', detail: '正文请求失败: ' + String(e.message || e).slice(0, 60) }; continue }
      if (!res || !res.ok) { failure = failure || { code: 'content_fetch_failed', detail: '正文 HTTP ' + (res && res.status) }; continue }
      let html
      try { html = await net.readText(res, Math.min(tmo, remain)) } catch (e) { html = '' }
      let v
      try { v = rule.applyRule(html, contentExpr) } catch (e) { v = undefined }
      if (v && v.__unsupported) { failure = failure || { code: 'content_unsupported', detail: '正文规则含 JS，引擎无法执行' }; break }
      const txt = Array.isArray(v) ? v.join('\n') : (v == null ? '' : String(v))
      const prob = contentProblem(txt, minChars)
      if (prob) { failure = failure || { code: prob }; break }
      texts.push(txt)
    }
  } catch (e) {
    failure = failure || { code: 'content_fetch_failed', detail: String(e.message || e).slice(0, 60) }
  }

  if (failure) {
    const detail = failure.detail || ('正文校验未通过（' + failure.code + '）')
    return {
      status: 'weak',
      detail: sanitizeDetail(detail),
      evidence: { failureReason: failure.code, chapterCount, sampled: texts.length },
      steps: steps.concat([{ step: 'content', ok: false, code: failure.code }])
    }
  }
  if (texts.length < 2) {
    return {
      status: 'weak', detail: '正文抽样不足 2 章，无法校验互斥',
      evidence: { failureReason: 'content_fetch_failed', chapterCount, sampled: texts.length },
      steps: steps.concat([{ step: 'content', ok: false, code: 'content_fetch_failed' }])
    }
  }
  if (!distinctContents(texts)) {
    return {
      status: 'weak', detail: '各章正文前 200 字相同（疑似返回同一段公共内容）',
      evidence: { failureReason: 'content_duplicate', chapterCount, sampled: texts.length },
      steps: steps.concat([{ step: 'content', ok: false, code: 'content_duplicate' }])
    }
  }

  steps.push({ step: 'content', ok: true, sampled: texts.length })
  return { status: 'ok', detail: `全链路通过：目录 ${chapterCount} 章，正文 ${texts.length} 章校验通过`, steps }
}

/**
 * 测活单条（主入口）
 * @param {object} source 归一后的书源
 * @param {object} cfg check 配置
 * @param {object} kwConfig keywords.json
 * @returns {Promise<object>} 结果（含 status/detail/latencyMs/revision/evidence）
 */
/**
 * 【影子模式】对"测不了"的纯 JS 源，尝试用沙箱执行 JS 还原 searchUrl 并做一次搜索验证。
 * 硬性约束：只产出影子结论对象，**绝不写 health、绝不改主判定**，由调用方写进 _meta.shadowJsCheck。
 * 网络全部走 net 层（每跳 resolveHostIps+isPrivateIp 复检 + rateLimitAcquire 限速）。
 * 任何异常都收敛为 {shadowStatus:'shadow_error',...}，不向外抛。
 *
 * @returns {Promise<object>} {at, shadowStatus, shadowDetail, restoredUrl?, bookCount?, ajaxCalls?, failureReason?}
 *   shadowStatus ∈ rescued_ok | rescued_weak | still_unverifiable | shadow_skipped | shadow_error
 */
async function shadowCheckJsSource(source, cfg, kwConfig) {
  const at = Date.now()
  const out = { at, shadowStatus: 'shadow_error', shadowDetail: '', ajaxCalls: 0 }
  try {
    const searchUrl = String(source.searchUrl || '')
    if (!isPureJsSearchUrl(searchUrl)) {
      out.shadowStatus = 'shadow_skipped'
      out.shadowDetail = '非纯 JS searchUrl，影子仅针对测不了的纯 JS 源'
      return out
    }
    const baseUrl = String(source.bookSourceUrl || '')
    const timeoutMs = Number(cfg && cfg.timeoutMs) || 15000
    const kw = ((kwConfig && kwConfig.generic) || ['重生'])[0] || '重生'
    // 注入 fetcher：可注入 seam 供单测；默认 shadowJs 内部已带 SSRF+限速
    const fetcher = (cfg && cfg._shadowFetcher) || null
    // 注入整条 source：提供 variable/jsLib/getVariable 等，供 jsLib 自定义函数与 source.get() 使用
    const jsCtx = { key: kw, page: 1, baseUrl, timeoutMs, source, jsLib: source.jsLib || '' }
    if (fetcher) jsCtx.fetcher = fetcher

    const r = await runShadowJs(searchUrl, jsCtx)
    out.ajaxCalls = r.ajaxCalls || 0
    if (r.skipped) {
      out.shadowStatus = 'shadow_skipped'
      out.shadowDetail = sanitizeDetail(r.error || '影子执行跳过')
      return out
    }
    if (!r.ok || !r.value) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = sanitizeDetail('JS 未还原出 searchUrl：' + (r.error || '空结果'))
      out.failureReason = 'js_restore_failed'
      return out
    }

    // 还原后的 URL 走 buildSearchRequest（处理 POST 选项串），再按现有 HTTP 链路验证
    const restored = r.value
    out.restoredUrl = sanitizeDetail(String(restored).split(',')[0].slice(0, 200))
    const probeSource = Object.assign({}, source, { searchUrl: restored })
    const req = rule.buildSearchRequest(probeSource, kw, 1)
    if (!req.url || !/^https?:\/\//i.test(req.url)) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = '还原后的搜索地址非法'
      out.failureReason = 'restored_url_invalid'
      return out
    }

    // 每跳私网复检（防还原 URL 指向内网）——resolveHostIps 可经 cfg._shadowResolve 注入以便单测
    let host
    try { host = new URL(req.url).hostname } catch (e) { out.shadowDetail = '还原 URL 解析失败'; return out }
    const resolveFn = (cfg && cfg._shadowResolve) || net.resolveHostIps
    // 字面量 IP 主机直接判（防注入 DNS/ rebinding 绕过）：主机名本身是私网 IP 一律拒绝
    const isLiteralIp = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')
    if (isLiteralIp && net.isPrivateIp(host)) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = '还原后目标为私网/回环字面量，拒绝请求（SSRF 防护）'
      out.failureReason = 'private_ip'
      return out
    }
    const resolved = await resolveFn(host)
    if (!resolved.ok || (resolved.ips || []).some(net.isPrivateIp)) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = '还原后目标为私网/回环，拒绝请求（SSRF 防护）'
      out.failureReason = 'private_ip'
      return out
    }
    await net.rateLimitAcquire(host)
    let res
    try {
      const fetchFn = fetcher || net.fetchWithTimeout
      res = await fetchFn(req.url, { method: req.method, body: req.body, headers: req.headers }, timeoutMs)
    } catch (e) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = sanitizeDetail('还原后请求失败: ' + String(e && e.message || e).slice(0, 80))
      out.failureReason = 'fetch_failed'
      return out
    }
    if (!res || !res.ok) {
      out.shadowStatus = 'still_unverifiable'
      out.shadowDetail = '还原后 HTTP ' + (res && res.status)
      out.failureReason = 'http_' + (res && res.status)
      return out
    }
    let text
    try { text = await net.readText(res, timeoutMs) } catch (e) { text = '' }
    const extracted = rule.extractBookList(text, probeSource.ruleSearch)
    const books = (extracted && extracted.items) || []
    out.bookCount = books.length
    if (books.length > 0) {
      out.shadowStatus = 'rescued_ok'
      out.shadowDetail = `影子救活：JS 还原 searchUrl 后提取到 ${books.length} 条书单`
    } else {
      out.shadowStatus = 'rescued_weak'
      out.shadowDetail = '影子可见：JS 还原 searchUrl、站点可达，但未提取到书单（疑似需登录/规则失配）'
    }
    return out
  } catch (e) {
    out.shadowStatus = 'shadow_error'
    out.shadowDetail = sanitizeDetail('影子异常: ' + String(e && e.message || e).slice(0, 100))
    return out
  }
}

/** 测活内容口径：与展示/发布统一，优先已落库 _meta.facets.contentKind，回退旧 mediaType */
function resolveMediaType(source) {
  const fm = source && source._meta && source._meta.facets
  return (fm && fm.contentKind) || (source && source._meta && source._meta.mediaType) || 'text'
}

async function checkOne(source, cfg, kwConfig) {
  const revision = source._meta && source._meta.sha256 ? source._meta.sha256 : ''
  const base = { id: source.bookSourceUrl, name: source.bookSourceName, checkedAt: Date.now(), revision }
  const mediaType = resolveMediaType(source)
  const isText = mediaType === 'text'

  const pre = await precheck(source, cfg)
  if (pre.skip) return Object.assign(base, { status: pre.status, detail: sanitizeDetail(pre.detail || ''), evidence: pre.evidence || null })

  // 快扫 socket 用 node:net 直连、不走代理：代理环境下必超时白等 2s 且 0 拦截，故跳过。
  // 直连环境仍跑快扫（有用）；cfg.fastScan=false 保留手动关闭开关。
  if (cfg && cfg.fastScan !== false && !net.getProxy() && pre.host && !pre.searchJs) {
    // 端口口径（审核中危-1）：优先取 searchUrl/exploreUrl 的显式端口（doSearch 实际请求它），
    // 只有它没显式端口时才回退 bookSourceUrl，最后默认 443/80。避免"主页443拒绝但搜索走8080"被误杀。
    // 快扫铁律不变：socket 不通仍有 HTTP 兜底，任何异常放行，绝不误伤。
    let port = 80
    const portOf = (u) => {
      const raw = String(u || '').split(/[,{]/)[0].trim()
      if (!raw) return null
      try {
        const x = new URL(raw.includes('://') ? raw : 'https://' + raw)
        return x.port ? Number(x.port) : (x.protocol === 'https:' ? 443 : 80)
      } catch (e) { return null }
    }
    const searchPort = portOf(source.searchUrl)
    const explorePort = portOf(source.exploreUrl)
    const basePort = portOf(source.bookSourceUrl)
    port = searchPort != null ? searchPort : (explorePort != null ? explorePort : (basePort != null ? basePort : 80))
    const scanned = await fastScan(pre.host, port, source, cfg, (cfg && cfg._fastScanDeps) || null)
    if (scanned) {
      scanned.checkedAt = base.checkedAt
      scanned.revision = revision
      scanned.id = base.id
      scanned.name = base.name
      return scanned
    }
  }

  // doSearch 上下文：JS 兜底用的 host/url + needs_interaction 收紧用的交互信号
  const ctx = { host: pre.host || '', url: source.bookSourceUrl || '', interactionSignal: !!pre.interactionSignal }
  // 批次4：动态选主通道（契约第四节）——有偏好且对应通道可用时显式指定，否则沿用默认（有代理走代理）
  const hasProxy = !!net.getProxy()
  const preferred = net.getPreferredChannel()
  let mainChannel = preferred || (hasProxy ? 'proxy' : 'direct')
  if (mainChannel === 'proxy' && !hasProxy) mainChannel = 'direct'
  if (preferred) ctx.channel = mainChannel

  // 关键词：优先站点专属，否则通用
  let keywords = []
  const host = pre.host || ''
  for (const [domain, kws] of Object.entries((kwConfig && kwConfig.domainSpecific) || {})) {
    if (host === domain || host.endsWith('.' + domain)) { keywords = kws.slice(); break }
  }
  if (!keywords.length) keywords = ((kwConfig && kwConfig.generic) || []).slice()
  if (!keywords.length) keywords = ['重生']

  // 关键词数量可配置、默认1（实测 1 个词最快，状态分布不变）；最多2，break 逻辑不变（第一个 ok 就停）
  const kwN = Math.max(1, Math.min(2, Number(cfg && cfg.checkKeywords) || 1))
  let best = null
  for (const kw of keywords.slice(0, kwN)) {
    const r = await doSearch(source, kw, cfg, mediaType, ctx)
    if (!best || STATUS_RANK[r.status] > STATUS_RANK[best.status]) best = r
    // 通道健康分：结构性失败（SSRF/无URL/不支持）不计入，其余按 ok/weak 成功计
    if (!net.isStructuralFailure(r.evidence && r.evidence.failureReason)) {
      net.noteChannelResult(mainChannel, r.status === 'ok' || r.status === 'weak')
    }
    if (r.status === 'ok') break
  }

  // 双通道测活（方案A）：主通道网络类失败时，换另一条通道复测1次（更短超时）。
  // 主通道：有全局代理=代理，无代理=直连；另一通道=强制直连/强制代理。
  // 只复测网络类失败；复测成功(ok/weak)用复测结果，失败保留原判定（不变差）。
  let dualRechecked = false // 是否已做过换通道复测（成功覆盖判定）——用于与 flaky 复检错开，避免重复请求
  if (isSwitchableFailure(best) && !(cfg && cfg.dualChannel === false)) {
    const altChannel = mainChannel === 'proxy' ? 'direct' : 'proxy'
    // 无代理又要强制代理时跳过（拿不到代理 URL）
    if (altChannel === 'direct' || hasProxy) {
      dualRechecked = true // 双通道已执行复测（无论成败），flaky 不再重复请求
      const originalReason = (best.evidence && best.evidence.failureReason) || ''
      const altCtx = Object.assign({}, ctx, { channel: altChannel })
      const altTimeout = Math.max(3000, Math.floor((Number(cfg && cfg.timeoutMs) || 15000) / 2))
      const altCfg = Object.assign({}, cfg, { timeoutMs: altTimeout })
      try {
        const r2 = await doSearch(source, keywords[0], altCfg, mediaType, altCtx)
        // 通道健康分：结构性失败不计入
        if (!net.isStructuralFailure(r2.evidence && r2.evidence.failureReason)) {
          net.noteChannelResult(altChannel, r2.status === 'ok' || r2.status === 'weak')
        }
        if (STATUS_RANK[r2.status] > STATUS_RANK[best.status]) {
          // 换通道后判定了（或更好）→ 用复测结果，记切换证据
          r2.evidence = Object.assign({}, r2.evidence || {}, {
            channelSwitched: true, finalChannel: altChannel, originalFailure: originalReason
          })
          best = r2
        } else {
          best.evidence = Object.assign({}, best.evidence || {}, {
            dualChecked: true, finalChannel: mainChannel, originalFailure: originalReason
          })
        }
      } catch (e) {
        // 复测异常不影响原判定
        best.evidence = Object.assign({}, best.evidence || {}, { dualChecked: true, dualCheckError: sanitizeDetail(String(e.message || e).slice(0, 80)) })
      }
    }
  }

  // flaky 复检（P4）：仅网络类失败、且双通道复测未成功覆盖时，隔约3秒同通道再测一次。
  // 与双通道职责分开：双通道=换出口重试（成功直接判 ok）；flaky=同通道延时重试（成功只标 flaky/weak，
  // 表示"疑似可用"，不直接判 ok，避免把偶发抖动当稳定可用）。规则类失败（4xx/5xx/反爬/规则失配）不复检。
  // 默认开启，成本低；cfg.flakyRecheck===false 关闭，延迟 cfg.flakyRecheckDelayMs（默认3000）。
  if (isFlakyCandidate(best) && !dualRechecked && cfg && cfg.flakyRecheck !== false) {
    const delay = Math.max(0, Number(cfg.flakyRecheckDelayMs) || 3000)
    if (delay) await new Promise(res => setTimeout(res, delay))
    try {
      const r3 = await doSearch(source, keywords[0], cfg, mediaType, ctx)
      if (STATUS_RANK[r3.status] > STATUS_RANK[best.status] && (r3.status === 'ok' || r3.status === 'weak')) {
        // 第二次同通道通过 → 标 flaky：疑似可用，但不直接判 ok（降为 weak），打分/展示可据此扣分。
        r3.evidence = Object.assign({}, r3.evidence || {}, {
          flaky: true, flakyRecheck: true, originalFailure: (best.evidence && best.evidence.failureReason) || ''
        })
        r3.status = 'weak'
        r3.detail = '疑似可用（网络抖动后复检通过）' + (r3.detail ? '；' + r3.detail : '')
        best = r3
      } else {
        best.evidence = Object.assign({}, best.evidence || {}, { flakyRechecked: true, flakyStillFailed: true })
      }
    } catch (e) {
      best.evidence = Object.assign({}, best.evidence || {}, { flakyRechecked: true, flakyCheckError: sanitizeDetail(String(e.message || e).slice(0, 80)) })
    }
  }

  // 静态列表探测、全链路只针对文本源（漫画/有声/视频/文件走轻量搜索校验即可）
  if (isText && best.status === 'ok' && cfg.staticListCheck) {
    const probeKw = ((kwConfig && kwConfig.staticProbe) || ['zzzzz'])[0]
    const probe = await doSearch(source, probeKw, cfg)
    if (probe.status === 'ok') {
      const d = detectStaticList(best.books, probe.books, cfg)
      if (d.staticSuspect) {
        best.evidence = Object.assign({}, best.evidence, { staticSuspect: true, staticOverlap: d.overlap })
        pushLog({ module: '测活', level: 'warn', msg: (source.bookSourceName || '') + ` 疑似静态列表(overlap=${d.overlap})，仍判 ok 供复核` })
      }
    }
  }

  // 全链路（仅文本源、ok 且 depth=full）
  if (isText && best.status === 'ok' && String(cfg.depth || '').toLowerCase() === 'full') {
    const priorEvidence = best.evidence || {}
    const chain = await fullChainCheck(source, best.books && best.books[0], cfg)
    if (STATUS_RANK[chain.status] < STATUS_RANK[best.status]) {
      // 全链路降级时保留静态标记
      if (priorEvidence.staticSuspect) chain.evidence = Object.assign({}, chain.evidence, { staticSuspect: true, staticOverlap: priorEvidence.staticOverlap })
      best = chain
    } else {
      best.detail += '；' + chain.detail
    }
  }

  const safeDetail = sanitizeDetail(best.detail)
  pushLog({ module: '测活', level: best.status === 'ok' ? 'info' : 'warn', msg: (source.bookSourceName || source.bookSourceUrl) + ' → ' + best.status + ' (' + safeDetail + ')' })
  // 关键：透传 transient 标记，否则 applyHealth 的"瞬时失败不推翻已验证结论"保护永远走不到，
  // 一次网络抖动就会把已验证的 ok 打成 dead/blocked。
  return Object.assign(base, {
    status: best.status,
    detail: safeDetail,
    latencyMs: best.latencyMs || 0,
    evidence: best.evidence || null,
    transient: !!best.transient
  })
}

/**
 * 批量测活（低频串行 + 断点续跑）；onResult 回调用于实时回写。
 * workers 并发：默认 1（串行，保守起步，不改对外参数契约）；
 * workers>1 时仅并发跑 checkOne 的"网络等待"部分，源间抖动仍逐个串、per-domain 限速由 net 层把控。
 */
async function checkAll(sources, cfg, kwConfig, onResult) {
  const force = !!(cfg && cfg.force)
  const done = force ? new Set() : store.loadedTodayIds()
  const results = []
  const statuses = {} // 批次4 测活统计（契约第二节）：状态分布
  let changedCount = 0 // 状态翻转条数
  const exclude = cfg.excludeSources || []
  const now = Date.now()
  const workers = Math.min(8, Math.max(1, Number(cfg && cfg.workers) || 1))
  const queue = []
  for (const s of sources || []) {
    if (done.has(s.bookSourceUrl)) continue
    if (exclude.some(x => (s.bookSourceUrl || '').includes(x))) continue
    // 退避期内跳过：瞬时失败后按 retryAfterHours 等待，避免每次全量都重测刚失败的源。
    // force 模式下忽略退避（运营强制复测）。
    if (!force) {
      const h = s._meta && s._meta.health
      if (h && Number(h.retryAfterHours) > 0 && Number(h.lastFailAt) > 0) {
        if (now - Number(h.lastFailAt) < Number(h.retryAfterHours) * 3600 * 1000) continue
      }
      // 手机 PASSED 保护期内不自动重测（force 仍可强制复测）
      if (h && Number(h.protectedUntil) > now) continue
    }
    queue.push(s)
  }

  const processOne = async (s) => {
    let result
    try {
      result = await checkOne(s, cfg, kwConfig)
    } catch (e) {
      result = { id: s.bookSourceUrl, name: s.bookSourceName, status: 'uncheckable', detail: sanitizeDetail('测活异常: ' + String(e.message).slice(0, 80)), checkedAt: Date.now(), revision: (s._meta || {}).sha256 || '' }
    }
    // 【影子模式】默认关闭；开启时对"测不了"的纯 JS 源跑沙箱影子验证，只写 _meta.shadowJsCheck，不改 health/status。
    if (cfg && cfg.shadowJs && UNVERIFIABLE.has(result.status) && isPureJsSearchUrl(String(s.searchUrl || ''))) {
      try {
        const shadow = await shadowCheckJsSource(s, cfg, kwConfig)
        s._meta = s._meta || {}
        s._meta.shadowJsCheck = shadow
      } catch (e) {
        // 影子任何异常都不污染主判定
        s._meta = s._meta || {}
        s._meta.shadowJsCheck = { at: Date.now(), shadowStatus: 'shadow_error', shadowDetail: sanitizeDetail(String(e && e.message || e).slice(0, 100)), ajaxCalls: 0 }
      }
    }
    results.push(result)
    statuses[result.status] = (statuses[result.status] || 0) + 1
    store.appendHealthEvidence(result)
    if (onResult) {
      const changed = applyHealth(s, result, cfg)
      if (changed) changedCount++
      onResult(s, result, changed)
    }
    // 源间抖动 + sleep，防风控
    if (cfg.jitterMs) await new Promise(r => setTimeout(r, jitter(0, cfg.jitterMs)))
  }

  if (workers <= 1) {
    for (const s of queue) await processOne(s)
  } else {
    let cursor = 0
    const runners = []
    for (let i = 0; i < Math.min(workers, queue.length); i++) {
      runners.push((async () => { while (cursor < queue.length) { const s = queue[cursor++]; await processOne(s) } })())
    }
    await Promise.all(runners)
  }
  store.flushHealthEvidence() // 批次：本轮测活结束即刷盘健康证据，不等定时/退出
  // 批次4：测活统计挂到数组上（保留 results 数组兼容性，web 层可直接读 .checked/.statuses/.changed）
  results.checked = results.length
  results.statuses = statuses
  results.changed = changedCount
  return results
}

module.exports = { checkOne, checkAll, applyHealth, detectStaticList, backoffHours, precheck, doSearch, fullChainCheck, resolveMediaType, classifyFailure, jsDomainFallback, fastScan, tcpProbe, STATUS_RANK, VERIFIED, COOL_DOWN_HOURS, isSwitchableFailure, isFlakyCandidate, FLAKY_REASONS, contentProblem, tocProblem, distinctContents, extractChapterUrls, shadowCheckJsSource }
