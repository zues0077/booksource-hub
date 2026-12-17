'use strict'
/**
 * 通用站点目录采集器（默认关、骨架）：配置「列表页 URL + id 正则 + 详情端点模板 + 批大小」
 * 即可翻页取 id → 批量抓详情 → 评分入候选池。零依赖，复用 net。
 *
 * 参考契约（yck 类站点，docs/yck-collection-research.md，本期仅作配置模板非全量接入）：
 *   列表页 /<app>/<子页>/index.html?page=N → 正则提 id
 *   批量 /<app>/<子页>/jsons?id=1-2-3（每批 20~30，只认 -）
 *   详情 /<app>/<子页>/json/id/<id>.json
 *   禁止存 /d/ 短链；串行、分批，防大包 OOM。
 */

const score = require('./score')

async function discover(ctx, opts) {
  const o = opts || {}
  const net = ctx.net || require('../net')
  const listUrl = String(o.listUrl || (o.config && o.config.listUrl) || '').trim()
  const idRegex = String(o.idRegex || (o.config && o.config.idRegex) || '').trim()
  const detailTpl = String(o.detailTpl || (o.config && o.config.detailTpl) || '').trim()
  const pages = Math.min(Number(o.pages) || 1, 20)
  const batchSize = Math.min(Number(o.batchSize) || 20, 30)
  const maxCandidates = Math.min(Number(o.maxCandidates) || 50, 50)
  const timeoutMs = Number(o.timeoutMs) || 10000
  if (!listUrl || !detailTpl) return []

  let re
  try { re = idRegex ? new RegExp(idRegex, 'g') : null } catch (e) { return [] }
  const ids = []
  for (let p = 1; p <= pages && ids.length < maxCandidates; p++) {
    const pageUrl = listUrl.includes('{page}') ? listUrl.replace(/\{page\}/g, p) : (listUrl + (listUrl.includes('?') ? '&' : '?') + 'page=' + p)
    let html
    try {
      const res = await net.fetchWithTimeout(pageUrl, { headers: { 'User-Agent': net.UA } }, timeoutMs)
      if (!res.ok) continue
      html = await net.readText(res, timeoutMs)
    } catch (e) { continue }
    if (re) {
      re.lastIndex = 0
      let m
      while ((m = re.exec(html)) && ids.length < maxCandidates) {
        const id = m[1] || m[0]
        if (!ids.includes(id)) ids.push(id)
      }
    }
    await net.sleep(200)
  }

  // 串行分批抓详情（避免并发打爆 / OOM）
  const out = []
  for (let i = 0; i < ids.length && out.length < maxCandidates; i++) {
    const url = detailTpl.replace(/\{id\}/g, encodeURIComponent(ids[i]))
    try {
      const res = await net.fetchWithTimeout(url, { headers: { 'User-Agent': net.UA, Accept: 'application/json,*/*' } }, timeoutMs)
      if (!res.ok) continue
      const text = await net.readText(res, timeoutMs)
      const items = score.tryParse(text, ctx)
      const sc = score.scoreCandidate(items, { url, name: ids[i] })
      out.push({
        target: url, kind: 'bookSource', tier: 3, origin: 'webdir',
        score: sc.score, evidence: sc.evidence, accept: sc.accept,
        meta: { id: ids[i], listUrl }
      })
    } catch (e) { /* 单条失败跳过 */ }
    // 每域限速由 net.rateLimitAcquire 统一处理
    await net.sleep(100)
  }
  return out
}

module.exports = { id: 'webdir', label: '通用站点目录', tier: 3, enabledByDefault: false, description: '配置列表页+id正则+详情模板，翻页抓取（骨架，需配置）', discover }
