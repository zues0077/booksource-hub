'use strict'
/** 手工登记采集器（默认开）：探测单个 URL / GitHub owner/repo，抓内容→评分→候选。 */

const score = require('./score')

async function discover(ctx, opts) {
  const o = opts || {}
  const target = String(o.url || o.target || '').trim()
  if (!target) return []
  const net = ctx.net || require('../net')
  const timeoutMs = Number(o.timeoutMs) || 12000

  // owner/repo → GitHub API 取默认分支 tree，找 booksource 类 json
  let candidates = []
  if (/^[\w.-]+\/[\w.-]+$/.test(target)) {
    candidates = await fromRepo(target, ctx, timeoutMs)
  } else if (/^https?:\/\//.test(target)) {
    candidates = await fromUrl(target, ctx, o, timeoutMs)
  }
  return candidates
}

async function fromRepo(repo, ctx, timeoutMs) {
  const net = ctx.net || require('../net')
  const token = String((ctx.config && ctx.config.githubToken) || '')
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/vnd.github+json' }, token ? { Authorization: 'Bearer ' + token } : {})
  try {
    const metaRes = await net.fetchWithTimeout('https://api.github.com/repos/' + repo, { headers }, timeoutMs)
    if (!metaRes.ok) return []
    const meta = await metaRes.json()
    const branch = meta.default_branch || 'main'
    const treeRes = await net.fetchWithTimeout('https://api.github.com/repos/' + repo + '/git/trees/' + branch + '?recursive=1', { headers }, timeoutMs)
    if (!treeRes.ok) return []
    const tree = await treeRes.json()
    const paths = (tree.tree || []).filter(x => x.type === 'blob' && /\.json$/i.test(x.path) &&
      /booksource|source|shuyuan|legado|rule|rss/i.test(x.path) && !/node_modules|test|example|doc/i.test(x.path))
      .slice(0, 10).map(x => x.path)
    if (!paths.length) return []
    // 抽第一个文件评分
    const raw = 'https://raw.githubusercontent.com/' + repo + '/' + branch + '/' + paths[0]
    const res = await net.fetchWithTimeout(raw, { headers: { 'User-Agent': net.UA } }, timeoutMs)
    if (!res.ok) return []
    const text = await net.readText(res, timeoutMs)
    const items = score.tryParse(text, ctx)
    const sc = score.scoreCandidate(items, { name: repo, description: meta.description, topics: (meta.topics || []).join(','), url: repo, paths, stars: meta.stargazers_count })
    return [{
      target: raw, kind: 'bookSource', tier: 1, origin: 'manual',
      score: sc.score, evidence: sc.evidence, accept: sc.accept,
      meta: { name: repo, stars: meta.stargazers_count, paths }
    }]
  } catch (e) { return [] }
}

async function fromUrl(url, ctx, o, timeoutMs) {
  const net = ctx.net || require('../net')
  try {
    const res = await net.fetchWithTimeout(url, { headers: { 'User-Agent': net.UA, Accept: 'application/json,*/*' } }, timeoutMs)
    if (!res.ok) return []
    const text = await net.readText(res, timeoutMs)
    const items = score.tryParse(text, ctx)
    const sc = score.scoreCandidate(items, { url, name: url })
    return [{ target: url, kind: 'bookSource', tier: 1, origin: 'manual', score: sc.score, evidence: sc.evidence, accept: sc.accept }]
  } catch (e) { return [] }
}

module.exports = { id: 'manual', label: '手工登记', tier: 1, enabledByDefault: true, description: '探测单个 URL 或 GitHub owner/repo', discover }
