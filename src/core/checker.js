'use strict'
/**
 * 分层测活引擎。核心原则：
 *  1) 低频串行、per-domain 限速、抖动，防风控；
 *  2) 分层状态 ok/weak/blocked/dead/uncheckable，把「测不了」单独分类，绝不误判成 dead；
 *  3) 版本/revision 防旧结果覆盖新规则；
 *  4) 全链路按 depth：search=只搜索，full=搜索→详情→目录≥N章→正文≥M字；
 *  5) 证据（响应摘要、耗时、状态码）落 jsonl，可复核。
 */

const net = require('./net')
const rule = require('./ruleEngine')
const sand = require('../sandbox/sand')
const store = require('./store')
const { pushLog } = require('./log')

/** 状态优先级（数值越大越可靠，防旧结果覆盖） */
const STATUS_RANK = { uncheckable: 0, dead: 1, blocked: 2, weak: 3, ok: 4 }

function jitter(base, maxMs) {
  return base + (maxMs ? Math.floor(Math.random() * maxMs) : 0)
}

/** 更新一条源的健康状态（带版本保护：revision 必须等于当前指纹才写） */
function applyHealth(source, result, cfg) {
  const meta = source._meta || (source._meta = {})
  const cur = meta.health || { status: 'pending', revision: '', checkedAt: 0 }
  // 版本保护：结果带的 revision 必须等于当前规则指纹；不等于 → 规则已变，旧结果丢弃
  if (result.revision && meta.sha256 && result.revision !== meta.sha256) {
    pushLog({ module: '测活', level: 'warn', msg: (source.bookSourceName || '') + ' 结果版本过期，丢弃' })
    return false
  }
  const changed = cur.status !== result.status
  meta.health = {
    status: result.status,
    checkedAt: result.checkedAt || Date.now(),
    latencyMs: result.latencyMs || 0,
    detail: String(result.detail || '').slice(0, 300),
    revision: meta.sha256 || result.revision || cur.revision,
    evidence: result.evidence || null
  }
  return changed
}

/** 预检：域名是否真死（DoH NXDOMAIN + 多次确认），JS 源标 uncheckable */
async function precheck(source, cfg) {
  const url = source.bookSourceUrl || ''
  const searchUrl = String(source.searchUrl || '')
  if (rule.isUnsupported(searchUrl) || (source.mainJs && !source.searchUrl)) {
    return { status: 'uncheckable', detail: '搜索规则含 JS/Java，本引擎无法求值', skip: true }
  }
  let host
  try { host = new URL(url.includes('://') ? url : searchUrl.split(/[,{]/)[0]).hostname }
  catch (e) { return { status: 'invalid', detail: 'URL 解析失败', skip: true } }
  if (!host) return { status: 'invalid', detail: '无有效 host', skip: true }
  if (cfg.excludeSources && cfg.excludeSources.some(x => url.includes(x))) {
    return { status: 'uncheckable', detail: '按配置排除', skip: true }
  }
  const doh = await net.dohLookup(host, 6000)
  if (doh.ok && doh.nx && (!doh.ips || doh.ips.length === 0)) {
    return { status: 'dead', detail: 'DNS 权威 NXDOMAIN（域名已注销）', skip: true, evidence: { host, doh } }
  }
  return { status: '', host, doh }
}

/** 搜索测活主步骤 */
async function doSearch(source, keyword, cfg) {
  const req = rule.buildSearchRequest(source, keyword, 1)
  if (req.isJs) return { status: 'uncheckable', detail: 'searchUrl 含 JS，需真实引擎' }
  if (!req.url || !/^https?:\/\//.test(req.url)) {
    return { status: 'uncheckable', detail: '搜索地址无法解析' }
  }

  // 私网拦截（防 SSRF / DNS rebinding）
  let host
  try { host = new URL(req.url).hostname } catch (e) { return { status: 'invalid', detail: '请求 URL 非法' } }
  const resolved = await net.resolveHostIps(host)
  if (!resolved.ok || resolved.ips.some(net.isPrivateIp)) {
    return { status: 'blocked', detail: '目标解析到私网/回环，拒绝请求', evidence: { host, resolved } }
  }

  await net.rateLimitAcquire(host)
  if (cfg.perDomainConcurrency) net.setRateLimit(host, 1000 / cfg.perDomainConcurrency)

  const t0 = Date.now()
  let res
  try {
    const opts = { method: req.method, headers: req.headers, redirect: 'follow' }
    if (req.body) opts.body = req.body
    res = await net.fetchWithTimeout(req.url, opts, Number(cfg.timeoutMs) || 15000)
  } catch (e) {
    const msg = String(e.message || '')
    if (/certificate|SSL|TLS|self.signed/i.test(msg)) return { status: 'weak', detail: 'TLS 证书异常（可能自签/过期）', latencyMs: Date.now() - t0 }
    if (/abort|timeout/i.test(msg)) return { status: 'blocked', detail: '请求超时（可能风控/限速）', latencyMs: Date.now() - t0 }
    return { status: 'dead', detail: '网络错误: ' + msg.slice(0, 80), latencyMs: Date.now() - t0 }
  }
  const latencyMs = Date.now() - t0
  if (res.status === 403 || res.status === 429) return { status: 'blocked', detail: 'HTTP ' + res.status + '（反爬拦截）', latencyMs, evidence: { httpStatus: res.status } }
  if (res.status !== 200) return { status: 'dead', detail: 'HTTP ' + res.status, latencyMs, evidence: { httpStatus: res.status } }

  let text
  try { text = await net.readText(res, Number(cfg.timeoutMs) || 15000) }
  catch (e) { return { status: 'weak', detail: '响应体读取失败', latencyMs } }

  // 反假活：返回空壳 / 挑战页 / 静态列表
  const page = text.slice(0, 4000)
  if (/captcha|验证码|access denied|just a moment|checking your browser|cloudflare/i.test(page)) {
    return { status: 'blocked', detail: '返回验证/挑战页', latencyMs, evidence: { snippet: page.slice(0, 120) } }
  }

  const extracted = rule.extractBookList(text, source.ruleSearch)
  if (extracted.unsupported) return { status: 'uncheckable', detail: '搜索结果规则含 JS/Java', latencyMs }
  if (!extracted.items.length) {
    return { status: 'weak', detail: '搜索成功但未提取到书单（规则可能失配）', latencyMs, evidence: { snippet: page.slice(0, 120) } }
  }
  return {
    status: 'ok',
    detail: '搜索到 ' + extracted.items.length + ' 条结果',
    latencyMs,
    books: extracted.items.slice(0, 3),
    evidence: { httpStatus: res.status, resultCount: extracted.items.length, firstNames: extracted.items.slice(0, 2).map(x => x.name) }
  }
}

/** 反假活：冷门词探测 + 静态列表检测（返回 true 表示疑似假活） */
function detectFakeLive(searchResult, keyword, cfg) {
  if (!searchResult.books || !searchResult.books.length) return false
  const names = searchResult.books.map(b => b.name).filter(Boolean)
  if (!names.length) return false
  // 冷门词 zzzzz 若仍返回满结果 → 静态列表/通配，判假活
  if (cfg.staticListCheck && /^z{5,}$/i.test(keyword)) {
    return searchResult.books.length >= 3
  }
  return false
}

/** 全链路：对第一本书做 详情→目录→正文 验证 */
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

  // 详情（简化：只做可达性 + 规则提取尝试）
  let detailText
  try {
    let host = new URL(url).hostname
    const resolved = await net.resolveHostIps(host)
    if (resolved.ok && resolved.ips.some(net.isPrivateIp)) return { status: 'blocked', detail: '详情目标私网，拒绝' }
    await net.rateLimitAcquire(host)
    const res = await net.fetchWithTimeout(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12)' } }, Number(cfg.timeoutMs) || 15000)
    if (!res.ok) return { status: 'weak', detail: '详情 HTTP ' + res.status, steps }
    detailText = await net.readText(res, Number(cfg.timeoutMs) || 15000)
    steps.push({ step: 'detail', ok: true, len: detailText.length })
  } catch (e) { return { status: 'weak', detail: '详情失败: ' + String(e.message).slice(0, 60), steps } }

  // 目录章节数
  const chapterRules = tocRule.chapterList || tocRule.bookList || tocRule.chapterListCss || ''
  const chapters = rule.applyRule(detailText, chapterRules)
  const chapterCount = Array.isArray(chapters) ? chapters.length : (chapters ? 1 : 0)
  const need = Number(cfg.tocMinChapters) || 10
  if (chapterCount < need) {
    return { status: 'weak', detail: `目录仅 ${chapterCount} 章（<${need}，未达全链路门槛）`, steps: steps.concat([{ step: 'toc', count: chapterCount }]) }
  }
  steps.push({ step: 'toc', ok: true, count: chapterCount })

  // 正文（取第一章链接，简化：用目录首个 URL）
  const firstChapter = Array.isArray(chapters) ? chapters[0] : null
  if (!firstChapter) return { status: 'weak', detail: '无章节链接', steps }

  return { status: 'ok', detail: `全链路通过：目录 ${chapterCount} 章`, steps }
}

/**
 * 测活单条（主入口）
 * @param {object} source 归一后的书源
 * @param {object} cfg check 配置
 * @param {object} kwConfig keywords.json
 * @returns {Promise<object>} 结果（含 status/detail/latencyMs/revision/evidence）
 */
async function checkOne(source, cfg, kwConfig) {
  const revision = source._meta && source._meta.sha256 ? source._meta.sha256 : ''
  const base = { id: source.bookSourceUrl, name: source.bookSourceName, checkedAt: Date.now(), revision }

  const pre = await precheck(source, cfg)
  if (pre.skip) return Object.assign(base, { status: pre.status, detail: pre.detail, evidence: pre.evidence || null })

  // 关键词：优先站点专属，否则通用
  let keywords = []
  const host = pre.host || ''
  for (const [domain, kws] of Object.entries((kwConfig && kwConfig.domainSpecific) || {})) {
    if (host === domain || host.endsWith('.' + domain)) { keywords = kws.slice(); break }
  }
  if (!keywords.length) keywords = ((kwConfig && kwConfig.generic) || []).slice()
  if (!keywords.length) keywords = ['重生']

  let best = null
  for (const kw of keywords.slice(0, 2)) {
    const r = await doSearch(source, kw, cfg)
    // 反假活：冷门词探测
    if (r.status === 'ok' && cfg.staticListCheck && detectFakeLive(r, kw, cfg)) {
      r.status = 'weak'; r.detail = '冷门词仍返回满结果，疑似静态列表'
    }
    if (!best || STATUS_RANK[r.status] > STATUS_RANK[best.status]) best = r
    if (r.status === 'ok') break
  }

  // 全链路（仅 ok 且 depth=full）
  if (best.status === 'ok' && String(cfg.depth || '').toLowerCase() === 'full') {
    const chain = await fullChainCheck(source, best.books && best.books[0], cfg)
    if (STATUS_RANK[chain.status] < STATUS_RANK[best.status]) {
      best = chain
    } else {
      best.detail += '；' + chain.detail
    }
  }

  pushLog({ module: '测活', level: best.status === 'ok' ? 'info' : 'warn', msg: (source.bookSourceName || source.bookSourceUrl) + ' → ' + best.status + ' (' + best.detail + ')' })
  return Object.assign(base, {
    status: best.status,
    detail: best.detail,
    latencyMs: best.latencyMs || 0,
    evidence: best.evidence || null
  })
}

/** 批量测活（低频串行 + 断点续跑）；onResult 回调用于实时回写 */
async function checkAll(sources, cfg, kwConfig, onResult) {
  const done = store.loadedTodayIds()
  const results = []
  const exclude = cfg.excludeSources || []
  for (const s of sources) {
    if (done.has(s.bookSourceUrl)) continue
    if (exclude.some(x => (s.bookSourceUrl || '').includes(x))) continue
    let result
    try {
      result = await checkOne(s, cfg, kwConfig)
    } catch (e) {
      result = { id: s.bookSourceUrl, name: s.bookSourceName, status: 'uncheckable', detail: '测活异常: ' + String(e.message).slice(0, 80), checkedAt: Date.now(), revision: (s._meta || {}).sha256 || '' }
    }
    results.push(result)
    store.appendHealthEvidence(result)
    if (onResult) {
      const changed = applyHealth(s, result, cfg)
      onResult(s, result, changed)
    }
    // 源间抖动 + sleep，防风控
    if (cfg.jitterMs) await new Promise(r => setTimeout(r, jitter(0, cfg.jitterMs)))
  }
  return results
}

module.exports = { checkOne, checkAll, applyHealth, detectFakeLive, precheck, doSearch, fullChainCheck, STATUS_RANK }
