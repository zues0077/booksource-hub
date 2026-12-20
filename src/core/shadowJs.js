'use strict'
/**
 * JS 书源「影子执行器」：在 node:vm 里执行 searchUrl 的 @js:/<js> 代码，
 * 尝试还原出真实的 searchUrl（含 java.ajax 场景），供影子测活对比，**不参与正式判定**。
 *
 * 安全设计（硬性约束）：
 *  1) vm 沙箱本身不发网络请求；java.ajax/get/post 只是「记录调用 → 中止」的垫片。
 *  2) 记录的 URL 全部回到主进程，由注入的 fetcher（默认 = net 层）抓取；
 *     默认 fetcher 每跳都做 resolveHostIps + isPrivateIp 复检 + rateLimitAcquire 限速，
 *     杜绝 JS 里 java.ajax 做 SSRF，也不绕过限速。
 *  3) 两阶段重放：Phase1 记录 ajax 调用并抛哨兵中止 → 主进程取回文本 → Phase2 同步回填重放。
 *  4) 任何异常都收敛为 {ok:false,...}，绝不让影子逻辑抛到主测活链路。
 */
const vm = require('node:vm')
const net = require('./net')

const AJAX_PAUSE = '__SHADOW_AJAX_PAUSE__'

/** 默认网络抓取器：每跳私网复检 + 限速 + 超时，复用 net 层既有护栏 */
async function defaultFetcher(url, opts = {}, timeoutMs = 8000) {
  let u = String(url || '').trim()
  if (!u) return { ok: false, error: '空 URL' }
  if (/^\/\//.test(u)) u = 'https:' + u
  let host
  try { host = new URL(u).hostname } catch (e) { return { ok: false, error: 'URL 非法' } }
  // 字面量私网 IP 直接拒绝，不依赖 DNS 解析（防 rebinding / DNS 注入绕过）
  if ((/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) && net.isPrivateIp(host))
    return { ok: false, error: '目标为私网/回环字面量，拒绝（SSRF 防护）' }
  // 每跳私网复检（防 JS java.ajax 做 SSRF / DNS rebinding）
  let resolved
  try { resolved = await net.resolveHostIps(host) }
  catch (e) { return { ok: false, error: 'DNS 校验失败' } }
  if (!resolved || !resolved.ok) return { ok: false, error: 'DNS 解析失败' }
  if ((resolved.ips || []).some(ip => net.isPrivateIp(String(ip).replace(/^::ffff:/, ''))))
    return { ok: false, error: '目标解析到私网/回环，拒绝（SSRF 防护）' }
  // 必做限速
  await net.rateLimitAcquire(host)
  let res
  try { res = await net.fetchWithTimeout(u, opts, timeoutMs) }
  catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 120) } }
  if (!res || !res.ok) return { ok: false, error: 'HTTP ' + (res && res.status) }
  try { return { ok: true, text: await net.readText(res, timeoutMs) } }
  catch (e) { return { ok: false, error: '读取响应失败' } }
}

/** 去掉 @js: 前缀 / <js> 包裹，取纯 JS 代码 */
function unwrapJs(expr) {
  let s = String(expr == null ? '' : expr).trim()
  if (/^@js:/i.test(s)) return s.replace(/^@js:/i, '').trim()
  if (/^<js[\s>]/i.test(s)) {
    s = s.replace(/^<js[^>]*>/i, '').replace(/<\/js>\s*$/i, '').trim()
  }
  return s
}

/** 判断 java.ajax 入参是不是 Legado 的 {url,method,body,headers} JSON 选项串 */
function parseAjaxArgs(args) {
  const a = args || []
  let url = String(a[0] == null ? '' : a[0]).trim()
  let opts = {}
  if (/^\{[\s\S]*\}$/.test(url)) {
    try { opts = JSON.parse(url); url = String(opts.url || '').trim() } catch (e) { /* 保持原样 */ }
  }
  const method = String(opts.method || (a[1] === 'POST' || a[2] === 'POST' ? 'POST' : 'GET')).toUpperCase()
  const body = opts.body != null ? opts.body : (method === 'POST' ? a[1] : undefined)
  const headers = opts.headers || (typeof a[2] === 'object' ? a[2] : (typeof a[3] === 'object' ? a[3] : {}))
  return { url, opts: { method, body, headers } }
}

/**
 * 执行一条 JS searchUrl 代码，返回可请求的 URL（含 POST 选项串）。
 * @param {string} expr searchUrl 原文（@js: 或 <js>）
 * @param {object} ctx {key,page,baseUrl,timeoutMs,fetcher}
 *   fetcher(url,opts,timeoutMs) 可注入以便单测（不联网）；默认用 net 层（带 SSRF+限速）。
 * @returns {Promise<{ok:boolean, value?:string, ajaxCalls:number, error?:string, skipped?:boolean}>}
 */
async function runShadowJs(expr, ctx = {}) {
  const code = unwrapJs(expr)
  if (!code) return { ok: false, ajaxCalls: 0, error: '无 JS 代码', skipped: true }
  const key = String(ctx.key == null ? '重生' : ctx.key)
  const page = Number(ctx.page) || 1
  const baseUrl = String(ctx.baseUrl || '')
  const timeoutMs = Number(ctx.timeoutMs) || 8000
  const fetcher = typeof ctx.fetcher === 'function' ? ctx.fetcher : defaultFetcher

  // 归一化相对 URL（java.ajax 里常见相对路径）
  function absolute(u) {
    u = String(u || '').trim()
    if (/^\/\//.test(u)) u = 'https:' + u
    if (baseUrl && !/^https?:\/\//i.test(u)) {
      try { u = new URL(u, baseUrl).href } catch (e) {}
    }
    return u
  }

  const calls = []        // Phase1 记录的 ajax 调用
  const cache = new Map() // url -> 文本（Phase2 回填）

  function makeSandbox(ajaxImpl) {
    // java.ajax/get/post 统一走 ajaxImpl
    const java = {
      ajax: (...args) => { const p = parseAjaxArgs(args); return ajaxImpl(p.url, p.opts) },
      get: (url, headers) => ajaxImpl(url, { method: 'GET', headers: headers || {} }),
      post: (url, body, headers) => ajaxImpl(url, { method: 'POST', body, headers: headers || {} }),
      encodeURI: (s) => { try { return encodeURI(String(s)) } catch (e) { return String(s) } },
      encodeURIComponent: (s) => { try { return encodeURIComponent(String(s)) } catch (e) { return String(s) } },
      decodeURIComponent: (s) => { try { return decodeURIComponent(String(s)) } catch (e) { return String(s) } },
      log: () => {}, toast: () => {},
      // 交互类能力影子模式不支持：抛可识别错误 → 记 skipped
      startBrowserAwait: () => { const e = new Error(AJAX_PAUSE); e.shadowReason = 'interaction'; throw e },
      getCookie: () => '',
    }
    const cookie = {
      getCookie: () => '', setCookie: () => {}, removeCookie: () => {}
    }
    return {
      key, page, result: '', input: '', baseUrl,
      java, cookie,
      cache: { get: k => cache.get(String(k)), put: (k, v) => { cache.set(String(k), v) }, clear: () => cache.clear() },
      String, Number, Boolean, Math, JSON, Date, RegExp, Array, Object,
      parseInt, parseFloat, isNaN, encodeURI, encodeURIComponent, decodeURI, decodeURIComponent,
    }
  }

  function evalOnce(ajaxImpl) {
    const sandbox = makeSandbox(ajaxImpl)
    return vm.runInNewContext('"use strict";\n' + code, sandbox, { timeout: timeoutMs })
  }

  // Phase1：java.ajax 记录调用后抛哨兵中止（纯计算源不会触发，直接拿到结果）
  let phase1
  try {
    phase1 = evalOnce((url, opts) => {
      const u = absolute(url)
      calls.push({ url: u, opts })
      const e = new Error(AJAX_PAUSE)
      e.shadowReason = 'network'
      throw e
    })
  } catch (e) {
    const reason = e && e.shadowReason
    if (reason === 'interaction') return { ok: false, ajaxCalls: 0, error: '需交互/WebView，影子不支持', skipped: true }
    if (reason !== 'network') return { ok: false, ajaxCalls: 0, error: 'JS 执行失败: ' + String(e && e.message || e).slice(0, 120) }
    // 网络暂停：继续取数
  }

  // 无网络调用 → 直接返回 Phase1 的纯计算结果
  if (!calls.length) {
    const v = phase1 == null ? '' : String(phase1)
    if (!v) return { ok: false, ajaxCalls: 0, error: 'JS 未产出 searchUrl' }
    return { ok: true, value: v, ajaxCalls: 0 }
  }

  // 主进程抓取（每跳已由 fetcher 做 SSRF+限速）
  for (const c of calls) {
    if (cache.has(c.url)) continue
    try {
      const r = await fetcher(c.url, c.opts, timeoutMs)
      cache.set(c.url, r && r.ok ? String(r.text || '') : '')
    } catch (e) { cache.set(c.url, '') }
  }

  // Phase2：同步回填 ajax 结果重放
  try {
    const phase2 = evalOnce((url, opts) => {
      const u = absolute(url)
      return cache.has(u) ? cache.get(u) : ''
    })
    const v = phase2 == null ? '' : String(phase2)
    if (!v) return { ok: false, ajaxCalls: calls.length, error: '回填后 JS 未产出 searchUrl' }
    return { ok: true, value: v, ajaxCalls: calls.length }
  } catch (e) {
    return { ok: false, ajaxCalls: calls.length, error: '重放失败: ' + String(e && e.message || e).slice(0, 120) }
  }
}

module.exports = { runShadowJs, defaultFetcher, unwrapJs, parseAjaxArgs, AJAX_PAUSE }
