'use strict'
/**
 * RssSource 订阅源检测（调研后按官方解析语义实现）。
 * 社区无成熟 RSS 测活工具，故照 readori/legado 的 RssSource.sortUrls() + RssParserByRule 流程实现：
 *   1) sortUrls：ruleArticles/sortUrl 按 && 或换行拆 "名称::URL"，空则回退 sourceUrl；<js>/@js: → uncheckable
 *   2) singleUrl：只取第一个 URL
 *   3) 抓列表：非2xx→dead，反爬页→blocked，空→dead
 *   4) ruleArticles 非空→按规则解析列表；空→默认 XML <item>
 *   5) ruleTitle 必须非空（官方只保留有标题的条目）；ruleLink 绝对化；rulePubDate 仅告警
 *   6) ruleDescription 非空→跳过正文；否则抓第一条 link 验 ruleContent
 * 状态独立存储：ok/weak/blocked/dead/invalid/unsupported/uncheckable，带 sortUrlHash + ruleHash 防覆盖。
 */

const crypto = require('node:crypto')
const net = require('./net')
const { sanitizeDetail } = require('./privacy')
const rule = require('./ruleEngine')
const { pushLog } = require('./log')

const STATUS_RANK = { uncheckable: 0, unsupported: 0, invalid: 1, dead: 2, blocked: 3, weak: 4, ok: 5 }
function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex') }

/** 拆 sortUrl：按 && 或换行，"名称::URL" 取 URL；空回退 sourceUrl */
function splitSortUrls(rssSource) {
  const raw = String(rssSource.sortUrl || '')
  if (/^\s*(<js>|@js:)/.test(raw)) return { urls: [], js: true }
  const parts = raw.split(/&&|\r?\n/).map(s => s.trim()).filter(Boolean)
  const urls = parts.map(p => {
    const i = p.indexOf('::')
    return (i > 0 ? p.slice(i + 2) : p).trim()
  }).filter(u => /^https?:\/\//.test(u))
  if (!urls.length && rssSource.sourceUrl) urls.push(String(rssSource.sourceUrl))
  return { urls, js: false }
}

function absolutize(link, baseUrl) {
  if (/^https?:\/\//.test(link)) return link
  if (/^\/\//.test(link)) return 'https:' + link
  try { return new URL(link, baseUrl).href } catch (e) { return link }
}

/** 检测单条 RssSource（内部实现，异常由外层 checkRssOne 兜底） */
async function checkRssOneInner(rssSource, cfg) {
  cfg = cfg || {}
  const sortInfo = splitSortUrls(rssSource)
  const ruleHash = sha(JSON.stringify({
    ruleArticles: rssSource.ruleArticles, ruleTitle: rssSource.ruleTitle,
    ruleLink: rssSource.ruleLink, rulePubDate: rssSource.rulePubDate,
    ruleContent: rssSource.ruleContent, sortUrl: rssSource.sortUrl
  }))
  const base = {
    id: rssSource.sourceUrl,
    name: rssSource.sourceName,
    checkedAt: Date.now(),
    ruleHash,
    sortUrlHash: sha(rssSource.sortUrl || rssSource.sourceUrl || '')
  }
  if (sortInfo.js) return Object.assign(base, { status: 'uncheckable', detail: 'sortUrl 含 JS，本引擎不执行' })
  if (!sortInfo.urls.length) return Object.assign(base, { status: 'invalid', detail: '无可用 sortUrl' })

  const listUrl = sortInfo.urls[0] // singleUrl 或取第一个频道
  let host
  try { host = new URL(listUrl).hostname } catch (e) { return Object.assign(base, { status: 'invalid', detail: '列表 URL 非法' }) }
  const resolved = await net.resolveHostIps(host)
  // 区分「DNS 解析失败」与「真解析到私网」：原来合并成 blocked/私网文案，会把域名解析不了的正常失效源误报成私网拒绝
  if (!resolved.ok) {
    return Object.assign(base, {
      status: 'blocked',
      detail: 'DNS 解析失败（当前网络无法解析域名）',
      evidence: { host, resolved, failureReason: resolved.reason || 'dns_error' }
    })
  }
  if (resolved.ips.some(net.isPrivateIp)) {
    return Object.assign(base, { status: 'blocked', detail: '列表目标私网/回环，拒绝', evidence: { host, resolved, failureReason: 'private_ip' } })
  }
  await net.rateLimitAcquire(host)

  let res, text
  const t0 = Date.now()
  try {
    res = await net.fetchWithTimeout(listUrl, { headers: { 'User-Agent': net.UA }, redirect: 'follow' }, Number(cfg.timeoutMs) || 15000)
  } catch (e) {
    const msg = String(e.message || '')
    return Object.assign(base, { status: 'dead', transient: /timeout|abort|network|ECONN/i.test(msg), detail: sanitizeDetail('列表请求失败: ' + msg.slice(0, 80)), latencyMs: Date.now() - t0 })
  }
  const latencyMs = Date.now() - t0
  if (res.status === 403 || res.status === 429) return Object.assign(base, { status: 'blocked', detail: 'HTTP ' + res.status + '（反爬）', latencyMs })
  if (res.status !== 200) return Object.assign(base, { status: 'dead', detail: 'HTTP ' + res.status, latencyMs })
  try { text = await net.readText(res, Number(cfg.timeoutMs) || 15000) }
  catch (e) { return Object.assign(base, { status: 'weak', detail: '响应体读取失败', latencyMs }) }
  if (!text.trim()) return Object.assign(base, { status: 'dead', detail: '列表响应为空', latencyMs })
  if (/captcha|access denied|just a moment|人机验证/i.test(text.slice(0, 3000))) {
    return Object.assign(base, { status: 'blocked', detail: '反爬验证页', latencyMs })
  }

  // 解析列表：ruleArticles 非空用规则；否则默认 XML <item>
  let items = []
  if (rssSource.ruleArticles) {
    const got = rule.applyRule(text, rssSource.ruleArticles)
    if (got && got.__unsupported) return Object.assign(base, { status: 'uncheckable', detail: 'ruleArticles 含 JS', latencyMs })
    items = Array.isArray(got) ? got : (got ? [got] : [])
    if (!items.length) return Object.assign(base, { status: 'invalid', detail: 'ruleArticles 解析出 0 条', latencyMs })
  } else {
    const matches = text.match(/<item[\s\S]*?<\/item>/gi) || []
    items = matches.map(m => {
      const pick = tag => { const r = new RegExp('<' + tag + '[^>]*>([\\s\\S]*?)<\\/' + tag + '>', 'i'); const x = m.match(r); return x ? rule.stripTags(x[1]).trim() : '' }
      return { title: pick('title'), link: pick('link'), pubDate: pick('pubDate'), description: pick('description') }
    })
    if (!items.length) return Object.assign(base, { status: 'invalid', detail: '默认 XML 解析出 0 条 item', latencyMs })
  }

  // 字段校验：title 必须非空（官方只保留有标题的条目）
  const titled = items.map(it => {
    let title = rssSource.ruleTitle ? rule.pickValue(text, rssSource.ruleTitle, it) : (it.title || it['$.title'] || '')
    let link = rssSource.ruleLink ? rule.pickValue(text, rssSource.ruleLink, it) : (it.link || it['$.link'] || '')
    let pubDate = rssSource.rulePubDate ? rule.pickValue(text, rssSource.rulePubDate, it) : (it.pubDate || '')
    let desc = rssSource.ruleDescription ? rule.pickValue(text, rssSource.ruleDescription, it) : (it.description || '')
    return { title: String(title || ''), link: link ? absolutize(String(link), listUrl) : '', pubDate: String(pubDate || ''), description: String(desc || '') }
  }).filter(x => x.title)
  if (!titled.length) return Object.assign(base, { status: 'invalid', detail: '所有条目无标题（ruleTitle 失配）', latencyMs })

  // 正文验证：有 description 跳过（官方调试流程），否则抓第一条 link 验 ruleContent
  let contentStatus = ''
  if (!rssSource.ruleDescription && titled[0].link && rssSource.ruleContent) {
    try {
      let chost = new URL(titled[0].link).hostname
      const cResolved = await net.resolveHostIps(chost)
      if (cResolved.ok && !cResolved.ips.some(net.isPrivateIp)) {
        await net.rateLimitAcquire(chost)
        const cres = await net.fetchWithTimeout(titled[0].link, { headers: { 'User-Agent': net.UA } }, Number(cfg.timeoutMs) || 15000)
        if (cres.ok) {
          const ctext = await net.readText(cres, Number(cfg.timeoutMs) || 15000)
          const content = rule.applyRule(ctext, rssSource.ruleContent)
          const cs = Array.isArray(content) ? content.join('') : String(content || '')
          contentStatus = cs.length >= 200 ? 'ok' : (cs.length >= 50 ? 'weak' : 'invalid')
        } else contentStatus = 'weak'
      }
    } catch (e) { contentStatus = 'weak' }
  }

  const detail = `列表 ${titled.length} 条有效` + (contentStatus ? `，正文 ${contentStatus}` : '') + (!titled[0].pubDate ? '（无日期，仅告警）' : '')
  const status = contentStatus === 'invalid' ? 'weak' : 'ok'
  pushLog({ module: '订阅测活', level: 'info', msg: (rssSource.sourceName || rssSource.sourceUrl) + ' → ' + status + ' (' + detail + ')' })
  return Object.assign(base, { status, detail, latencyMs, evidence: { itemCount: titled.length, firstTitle: titled[0].title, contentStatus } })
}

/**
 * 检测单条 RssSource（对外入口）：任何异常都转成 invalid 结果，绝不向外抛，
 * 避免一条畸形规则拖垮整批测活（web 层会逐条调用）。
 */
async function checkRssOne(rssSource, cfg) {
  try {
    return await checkRssOneInner(rssSource, cfg)
  } catch (e) {
    const base = {
      id: (rssSource && rssSource.sourceUrl) || '',
      name: (rssSource && rssSource.sourceName) || '',
      checkedAt: Date.now()
    }
    return Object.assign(base, {
      status: 'invalid',
      detail: sanitizeDetail('规则解析异常: ' + String((e && e.message) || e).slice(0, 80))
    })
  }
}

module.exports = { checkRssOne, splitSortUrls, STATUS_RANK, sha }
