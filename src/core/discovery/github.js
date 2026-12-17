'use strict'
/**
 * GitHub 搜索发现（默认关、需 Token）：关键词 → stars → 相关性 → 内容验真 → 负缓存。
 * 严格排除 readme（in:name,description），避开"正文提过书源"的无关仓库。
 * 这是唯一全自动适配器，maxTier<2 时 web 层直接拒绝调用。
 */

const score = require('./score')
const negcache = require('./negcache')

const SOURCE_REPO_RE = /书源|booksource|book_source|legado|阅读|订阅源|shuyuan|yuedu|source.*(书|read)/i
const TMP_FAIL_RE = /HTTP (403|429|5\d\d)|timeout|abort|fetch failed|请求超时/i

async function discover(ctx, opts) {
  const o = opts || {}
  const net = ctx.net || require('../net')
  const token = String((o.token || (ctx.config && ctx.config.githubToken) || '')).trim()
  if (!token) return []
  const keywords = Array.isArray(o.keywords) && o.keywords.length ? o.keywords : ['书源 legado', 'booksource 阅读']
  const perKw = Math.min(Number(o.maxReposPerKeyword) || 20, 30)
  const total = Math.min(Number(o.maxTotal) || 60, 100)
  const minStars = Number(o.minStars) || 100
  const maxStaleDays = Number(o.maxStaleDays) || 180
  const timeoutMs = Number(o.timeoutMs) || 12000
  const ttlDays = Number(o.negCacheTtlDays) || 7
  const headers = { 'User-Agent': net.UA, Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }

  const out = []
  const seen = new Set()
  for (const kw of keywords) {
    if (out.length >= total) break
    const q = encodeURIComponent(String(kw) + ' in:name,description')
    let items = []
    try {
      const res = await net.fetchWithTimeout('https://api.github.com/search/repositories?q=' + q + '&sort=stars&order=desc&per_page=' + perKw, { headers }, timeoutMs)
      if (!res.ok) { negcache.markNegative('kw:' + kw, 'HTTP ' + res.status); continue }
      const j = await res.json()
      items = Array.isArray(j.items) ? j.items : []
    } catch (e) { negcache.markNegative('kw:' + kw, 'temp:' + String(e.message).slice(0, 40)); continue }
    await net.sleep(300)

    for (const it of items) {
      if (out.length >= total) break
      const name = it.full_name || ''
      if (!name || seen.has(name)) continue
      seen.add(name)
      // star 门槛
      if ((it.stargazers_count || 0) < minStars) continue
      // 新鲜度
      const days = it.pushed_at ? (Date.now() - new Date(it.pushed_at).getTime()) / 86400000 : 9999
      if (days > maxStaleDays) continue
      // 相关性（身份四要素，不看 README）
      const hay = [it.full_name, it.name, it.description, (it.topics || []).join(' ')].filter(Boolean).join(' ')
      if (!SOURCE_REPO_RE.test(hay)) continue
      if (negcache.isNegative('repo:' + name, ttlDays)) continue
      // 内容验真
      const verified = await verify(it, ctx, headers, timeoutMs)
      if (!verified.ok) {
        negcache.markNegative('repo:' + name, verified.reason)
        continue
      }
      const sc = score.scoreCandidate(verified.items, {
        name, description: it.description, topics: (it.topics || []).join(','),
        url: name, paths: verified.paths, stars: it.stargazers_count, staleDays: days
      })
      out.push({
        target: verified.raw, kind: 'bookSource', tier: 2, origin: 'github',
        score: sc.score, evidence: sc.evidence, accept: sc.accept,
        meta: { repo: name, stars: it.stargazers_count, paths: verified.paths }
      })
    }
  }
  return out
}

/** 内容验真：取 tree → 抽检前 3 个书源类文件（排除 tests/examples/template） */
async function verify(repo, ctx, headers, timeoutMs) {
  const net = ctx.net || require('../net')
  const name = repo.full_name
  const branch = repo.default_branch || 'main'
  try {
    const treeRes = await net.fetchWithTimeout('https://api.github.com/repos/' + name + '/git/trees/' + branch + '?recursive=1', { headers }, timeoutMs)
    if (!treeRes.ok) return { ok: false, reason: 'HTTP ' + treeRes.status }
    const tree = await treeRes.json()
    const weak = /tests?|__tests__|specs?|fixtures?|examples?|demos?|samples?|docs?|templates?|tutorials?|dist|build|release|static|public/i
    const paths = (tree.tree || [])
      .filter(x => x.type === 'blob' && /\.json$/i.test(x.path) &&
        /booksource|source|shuyuan|legado|rss|rules?/i.test(x.path) && !weak.test(x.path))
      .slice(0, 3).map(x => x.path)
    if (!paths.length) return { ok: false, reason: '无书源类 json' }
    let good = 0, items = []
    for (const p of paths) {
      const raw = 'https://raw.githubusercontent.com/' + name + '/' + branch + '/' + p
      try {
        const res = await net.fetchWithTimeout(raw, { headers: { 'User-Agent': net.UA } }, timeoutMs)
        if (!res.ok) continue
        const text = await net.readText(res, timeoutMs)
        const parsed = score.tryParse(text, ctx)
        if (parsed.length) { good++; items = items.concat(parsed); if (items.length > 30) break }
      } catch (e) { if (TMP_FAIL_RE.test(String(e.message))) return { ok: false, reason: 'temp:' + String(e.message).slice(0, 40) } }
    }
    if (!good) return { ok: false, reason: '抽检无有效书源' }
    return { ok: true, items, paths, raw: 'https://raw.githubusercontent.com/' + name + '/' + branch + '/' + paths[0] }
  } catch (e) { return { ok: false, reason: 'temp:' + String(e.message).slice(0, 40) } }
}

module.exports = { id: 'github', label: 'GitHub 搜索', tier: 2, enabledByDefault: false, description: '关键词搜索 GitHub 仓库（默认关，需 Token）', discover }
