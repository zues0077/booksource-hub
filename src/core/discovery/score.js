'use strict'
/**
 * 候选相关性评分（0~100）。四路研判共识：内容指纹权重最高。
 * 判据：文本命中(15) + 文件结构(20) + 内容指纹(45) + 元数据(15) + 风险扣分。
 * ≥70 自动入 staged；50~69 人工灰区；<50 丢弃。
 */

function scoreCandidate(sources, meta) {
  const m = meta || {}
  const hay = [m.name, m.description, m.topics, m.url, m.path].filter(Boolean).join(' ').toLowerCase()
  let score = 0
  const evidence = []

  // 文本命中 15
  const kw = /书源|booksource|book_source|legado|阅读3|订阅源|音源|comic source|audiobook|yuedu|shuyuan/
  if (kw.test(hay)) { score += 15; evidence.push('文本命中书源关键词') }

  // 文件结构 20
  const paths = Array.isArray(m.paths) ? m.paths : []
  if (paths.length > 1) { score += 10; evidence.push('多文件/目录结构') }
  if (paths.some(p => /booksource|source|shuyuan|legado|rules?/i.test(p))) { score += 10; evidence.push('命中书源路径') }

  // 内容指纹 45（最关键）：解析后按 schema 校验必填字段命中率
  let parsedCount = 0
  let schemaHits = 0
  const items = Array.isArray(sources) ? sources : []
  for (const s of items) {
    if (!s || typeof s !== 'object') continue
    parsedCount++
    const isBook = !!(s.bookSourceUrl || (s.bookSourceName && s.searchUrl))
    const isRss = !!(s.sourceUrl || s.ruleArticles)
    const isRule = !!(s.group && (s.pattern || s.replacement))
    if (isBook || isRss || isRule) schemaHits++
  }
  if (parsedCount > 0 && schemaHits / parsedCount >= 0.8) {
    score += 45; evidence.push('内容指纹命中率≥80%（' + schemaHits + '/' + parsedCount + '）')
  } else if (parsedCount > 0 && schemaHits / parsedCount >= 0.4) {
    score += 25; evidence.push('内容指纹部分命中（' + schemaHits + '/' + parsedCount + '）')
  } else if (parsedCount > 0) {
    score -= 20; evidence.push('内容指纹命中率过低')
  }

  // 元数据 15
  const stars = Number(m.stars) || 0
  if (stars >= 100) { score += 10; evidence.push('star≥100') }
  const days = m.staleDays == null ? 9999 : Number(m.staleDays)
  if (days <= 180) { score += 5; evidence.push('近180天活跃') }

  // 风险扣分
  if (/成人|18\+|r18|nsfw|porn|博彩|引流/i.test(hay)) { score -= 10; evidence.push('命中敏感词') }
  if (m.obfuscated) { score -= 15; evidence.push('疑似混淆') }

  score = Math.max(0, Math.min(100, score))
  return {
    score,
    accept: score >= 70,
    gray: score >= 50 && score < 70,
    evidence: evidence.join('；') || '无明显特征',
    parsedCount,
    schemaHits
  }
}

/** 从文本解析书源列表（复用 parser），失败返回空数组 */
function tryParse(text, ctx) {
  try {
    const parser = (ctx && ctx.parser) || require('../parser')
    const r = parser.parseSourceList(text)
    return Array.isArray(r.items) ? r.items : []
  } catch (e) { return [] }
}

module.exports = { scoreCandidate, tryParse }
