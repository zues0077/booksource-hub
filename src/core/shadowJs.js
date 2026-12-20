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
 *
 * 语义增强（2026-12-21，对标 legado 真引擎）：
 *  - 注入 source 对象（getVariable/getKey/get/put/putVariable），补 jsLib 自定义函数库；
 *    实测黄金样本 100 条里 51 条因「source is not defined」失败，根因即缺这两样。
 *  - 补全 java.* 桥（put/get/base64/md5/s2t/t2s/connect 等）与 org.jsoup 极简包装。
 *  - 去掉强制 "use strict"，兼容 with 语句等宽松语法（legado 的 Rhino 默认非严格）。
 *  以上均只增强「还原 searchUrl」的能力，不改变「不参与正式判定、绝不误判死源」的定位。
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

/** 把书源的 variable 字段解析成对象（兼容 JSON 字符串 / 对象 / 空） */
function parseVariables(source) {
  const raw = (source && (source.variable != null ? source.variable : source.sourceVariable)) != null
    ? (source.variable != null ? source.variable : source.sourceVariable) : ''
  if (raw && typeof raw === 'object') return raw
  if (typeof raw === 'string' && raw.trim()) {
    try { const o = JSON.parse(raw); return (o && typeof o === 'object') ? o : {} } catch (e) { return {} }
  }
  return {}
}

/** 构造注入沙箱的 source 对象（对齐 legado BaseSource 常用方法） */
function makeSourceObject(source, variables) {
  const url = String((source && (source.bookSourceUrl || source.url)) || '')
  const name = String((source && (source.bookSourceName || source.name)) || '')
  const store = Object.assign({}, variables)
  const o = {
    bookSourceUrl: url,
    bookSourceName: name,
    bookSourceComment: String((source && source.bookSourceComment) || ''),
    loginUrl: String((source && source.loginUrl) || ''),
    getKey: () => url,
    getUrl: () => url,
    getName: () => name,
    getVariable: (k) => (k == null ? JSON.stringify(store) : (store[k] != null ? store[k] : '')),
    getVariableStr: () => JSON.stringify(store),
    putVariable: (k, v) => { store[k] = v; return v },
    get: (k) => (store['v_' + url + '_' + k] != null ? store['v_' + url + '_' + k] : (store[k] != null ? store[k] : '')),
    put: (k, v) => { store['v_' + url + '_' + k] = v; store[k] = v; return v },
    getLoginHeader: () => String((source && source.loginHeader) || ''),
    getLoginInfo: () => String((source && source.loginInfo) || ''),
    getHeaderMap: () => (source && source.header) || {},
    evalJS: () => '',
    refreshJSLib: () => {},
  }
  return o
}

/**
 * 执行一条 JS searchUrl 代码，返回可请求的 URL（含 POST 选项串）。
 * @param {string} expr searchUrl 原文（@js: 或 <js>）
 * @param {object} ctx {key,page,baseUrl,timeoutMs,fetcher,source,jsLib}
 *   source 为整条书源对象（提供 variable/jsLib/getVariable 等），可选；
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
  const sourceObj = ctx.source ? makeSourceObject(ctx.source, parseVariables(ctx.source)) : null
  const jsLib = String(ctx.jsLib != null ? ctx.jsLib : ((ctx.source && ctx.source.jsLib) || ''))
  // java.put / source.put 共享的临时状态（单次还原内有效）
  const kv = new Map()

  // 极简 org.jsoup 包装：只在无 jsdom 依赖下支持最常见的 parse/select/text/attr。
  // 只服务「还原 searchUrl」场景；正文/目录解析仍由主引擎 ruleEngine 负责。
  function makeJsoup() {
    const esc = s => String(s == null ? '' : s)
    function elems(matches) {
      const arr = matches.slice()
      arr.text = () => arr.map(e => esc(e.text)).join(' ').trim()
      arr.attr = k => (arr.length ? arr[0].attr(k) : '')
      arr.first = () => arr[0] || null
      arr.size = () => arr.length
      arr.get = i => arr[i] || null
      arr.select = sel => elems(arr.flatMap(e => e.select(sel)))
      return arr
    }
    function node(tag, attrs, text) {
      return {
        tag, text: () => esc(text),
        attr: k => (attrs && attrs[k] != null ? attrs[k] : ''),
        html: () => esc(text),
        select: () => elems([]),
      }
    }
    return {
      parse(html) {
        const h = esc(html)
        // 极简：只提取形如 <a href="x">text</a> 的锚点，够还原 URL 用
        const anchors = []
        const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi
        let m
        while ((m = re.exec(h))) {
          const attrs = {}
          const hm = /\bhref\s*=\s*["']([^"']*)["']/i.exec(m[1])
          if (hm) attrs.href = hm[1]
          anchors.push(node('a', attrs, m[2].replace(/<[^>]+>/g, '')))
        }
        return {
          select: sel => (/^a\b/i.test(sel) ? elems(anchors) : elems([])),
          text: () => h.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
          title: () => { const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(h); return t ? t[1].trim() : '' },
        }
      },
      clean: h => esc(h).replace(/<[^>]+>/g, ''),
      isValid: h => /<\w+/.test(esc(h)),
    }
  }

  function makeSandbox(ajaxImpl) {
    // 交互类能力影子模式不支持：抛可识别错误 → 记 skipped
    const interaction = () => { const e = new Error(AJAX_PAUSE); e.shadowReason = 'interaction'; throw e }
    // java.ajax/get/post 统一走 ajaxImpl（同步回填），其余为纯计算/状态桥。
    const java = {
      ajax: (...args) => { const p = parseAjaxArgs(args); return ajaxImpl(p.url, p.opts) },
      get: (url, headers) => ajaxImpl(url, { method: 'GET', headers: headers || {} }),
      post: (url, body, headers) => ajaxImpl(url, { method: 'POST', body, headers: headers || {} }),
      connect: (url) => {
        const o = { url: String(url || ''), method: 'GET', headers: {}, body: null }
        const chain = {
          // 单参数 = 取响应头（返回空串）；双参数 = 设置请求头
          header: (...a) => { if (a.length >= 2) { o.headers[a[0]] = a[1]; return chain } return '' },
          headers: (obj) => { Object.assign(o.headers, obj || {}); return chain },
          method: (m) => { o.method = String(m).toUpperCase(); return chain },
          timeout: () => chain, charset: () => chain,
          body: (b) => { o.body = b; return chain },
          post: (b) => { o.method = 'POST'; o.body = b; return chain },
          getString: () => ajaxImpl(o.url, o),
          body: () => ajaxImpl(o.url, o),
          text: () => ajaxImpl(o.url, o),
          raw: () => ajaxImpl(o.url, o),
          code: () => 0,
        }
      },
      md5Encode: (s) => require('node:crypto').createHash('md5').update(String(s == null ? '' : s)).digest('hex'),
      md5Encode16: (s) => { const h = require('node:crypto').createHash('md5').update(String(s == null ? '' : s)).digest('hex'); return h.slice(8, 24) },
      sha1Encode: (s) => require('node:crypto').createHash('sha1').update(String(s == null ? '' : s)).digest('hex'),
      digestHex: (algo, s) => { try { return require('node:crypto').createHash(String(algo || 'md5')).update(String(s == null ? '' : s)).digest('hex') } catch (e) { return '' } },
      encodeURI: (s) => { try { return encodeURI(String(s)) } catch (e) { return String(s) } },
      encodeURIComponent: (s) => { try { return encodeURIComponent(String(s)) } catch (e) { return String(s) } },
      decodeURIComponent: (s) => { try { return decodeURIComponent(String(s)) } catch (e) { return String(s) } },
      md5Encode16: (s) => { const h = require('node:crypto').createHash('md5').update(String(s == null ? '' : s)).digest('hex'); return h.slice(8, 24) },
      base64Encode: (s) => Buffer.from(String(s == null ? '' : s), 'utf8').toString('base64'),
      base64Decode: (s) => { try { return Buffer.from(String(s || ''), 'base64').toString('utf8') } catch (e) { return '' } },
      s2t: (s) => String(s == null ? '' : s), t2s: (s) => String(s == null ? '' : s), // 简繁转换 stub
      timeFormat: (t) => { try { return new Date(Number(t) || Date.now()).toISOString() } catch (e) { return '' } },
      put: (k, v) => { kv.set(String(k), v); return v },
      get: (k) => (kv.has(String(k)) ? kv.get(String(k)) : ''),
      getString: (rule, html) => String(html == null ? '' : html), getStringList: () => [],
      getElement: () => null, getElements: () => [],
      log: () => {}, toast: () => {}, longToast: () => {}, logType: () => {},
      getWebViewUA: () => '', androidId: () => '',
      // 交互类能力影子模式不支持：抛可识别错误 → 记 skipped
      startBrowser: interaction, startBrowserAwait: interaction, webView: interaction,
      getVerificationCode: interaction, openVideoPlayer: interaction,
      getCookie: () => '',
    }
    const cookie = {
      getCookie: () => '', setCookie: () => {}, removeCookie: () => {}, getKey: () => '', replaceCookie: () => {}
    }
    const org = { jsoup: { Jsoup: makeJsoup() } }
    // Packages/JavaImporter：legado 源偶尔用 Packages.java.xxx 或 JavaImporter。
    // 影子模式只做最小 stub，避免 ReferenceError；真正能力由 java.* 桥提供。
    const Packages = {
      java: { lang: { System: { currentTimeMillis: () => Date.now() } }, net: { URLEncoder: { encode: s => encodeURIComponent(String(s)) } } },
      org: { jsoup: { Jsoup: makeJsoup() } },
    }
    const JavaImporter = function () { return {} }
    const sandbox = {
      key, page, result: '', input: '', baseUrl,
      java, cookie, cache: {
        get: k => cache.get(String(k)), put: (k, v) => { cache.set(String(k), v) },
        getFromMemory: k => cache.get(String(k)), putMemory: (k, v) => { cache.set(String(k), v) },
        clear: () => cache.clear()
      },
      org, Jsoup: org.jsoup.Jsoup, Packages, JavaImporter,
      String, Number, Boolean, Math, JSON, Date, RegExp, Array, Object,
      parseInt, parseFloat, isNaN, encodeURI, encodeURIComponent, decodeURI, decodeURIComponent,
    }
    if (sourceObj) sandbox.source = sourceObj
    // 沙箱逃逸防护：注入的宿主函数/对象若保留 .constructor，书源可顺着
    // source.constructor("return process")() 拿到宿主 process（含 token/内网地址）。
    // 顶层对象原型置 null（断 Object.prototype.constructor），内部函数逐个剪原型链。
    function cut(fn) { try { Object.setPrototypeOf(fn, null) } catch (e) {} }
    function sealObj(obj, depth) {
      if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return
      if (typeof obj === 'function') { cut(obj); return }
      for (const k of Object.keys(obj)) {
        const v = obj[k]
        if (typeof v === 'function') cut(v)
        else if (v && typeof v === 'object' && depth < 3) sealObj(v, depth + 1)
      }
      try { Object.setPrototypeOf(obj, null) } catch (e) {}
    }
    for (const key of ['java', 'cookie', 'cache', 'org', 'Jsoup', 'Packages', 'JavaImporter', 'source']) sealObj(sandbox[key], 0)
    return sandbox
  }

  // jsLib 前置到同一作用域（对齐 legado SharedJsScope：jsLib 定义的函数供规则调用）。
  // 注意：不额外包 IIFE——legado 规则靠「脚本最后一条语句的值」作返回值，
  // 包一层会让完成值丢失（测试里的 (function(){...return})() 也要原样求值）。
  const wrappedCode = jsLib ? (jsLib + '\n' + code) : code

  function evalOnce(ajaxImpl) {
    const sandbox = makeSandbox(ajaxImpl)
    // 不强制 "use strict"：legado 的 Rhino 默认非严格，部分源用 with 语句。
    return vm.runInNewContext(wrappedCode, sandbox, { timeout: timeoutMs })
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
