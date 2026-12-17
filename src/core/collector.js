'use strict'
/**
 * 采集：按上游白名单增量抓取 → 对比 sha256 → 写 raw 快照 → 交 parser。
 * 复用 net.js 的超时/限速；串行默认（workers=1）。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const net = require('./net')
const parser = require('./parser')
const store = require('./store')
const { pushLog } = require('./log')

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex') }

/**
 * 采集单个上游
 * @returns {Promise<{ok, added, updated, failed, items, error, sha256}>}
 */
async function collectOne(upstream, cfg, state) {
  const url = String(upstream.url || '').trim()
  if (!url) return { ok: false, error: '上游 URL 为空', items: [] }
  const headers = Object.assign({ 'User-Agent': net.UA, Accept: 'application/json,*/*' }, upstream.headers || {})
  const timeoutMs = Number(cfg.timeoutMs) || 15000

  await net.rateLimitAcquire(url)
  let res
  try {
    res = await net.fetchWithTimeout(url, { headers, redirect: 'follow' }, timeoutMs)
  } catch (e) {
    return { ok: false, error: '网络失败: ' + String(e.message).slice(0, 80), items: [] }
  }
  if (!res.ok) return { ok: false, error: 'HTTP ' + res.status, items: [] }

  const text = await net.readText(res, timeoutMs)
  const hash = sha256(text)

  // 增量：sha256 未变则跳过
  const prev = (state.cursors && state.cursors[upstream.id]) || {}
  if (prev.sha256 === hash) {
    pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 无变化，跳过' })
    return { ok: true, added: 0, updated: 0, failed: 0, items: [], sha256: hash, unchanged: true }
  }

  // raw 快照落盘
  try {
    const rawDir = store.dataPath('raw', upstream.id)
    fs.mkdirSync(rawDir, { recursive: true })
    fs.writeFileSync(require('node:path').join(rawDir, 'snapshot-' + Date.now() + '.json'), text, 'utf-8')
  } catch (e) { pushLog({ module: '采集', level: 'warn', msg: 'raw 快照写入失败: ' + String(e.message).slice(0, 60) }) }

  // 解析
  const parsed = parser.parseSourceList(text, upstream.kind || 'bookSource')
  let items = []
  if (upstream.kind === 'rssSource') {
    items = parsed.items.map(x => parser.normalizeRssSource(x, upstream.id)).filter(Boolean)
  } else if (upstream.kind === 'replaceRule') {
    items = parsed.items.map(x => parser.normalizeReplaceRule(x)).filter(Boolean)
  } else {
    items = parsed.items.map(x => parser.normalizeBookSource(x, upstream.id)).filter(Boolean)
  }

  state.cursors = state.cursors || {}
  state.cursors[upstream.id] = { sha256: hash, fetchedAt: Date.now(), total: parsed.items.length, kept: items.length }
  state.lastRun = state.lastRun || {}
  state.lastRun[upstream.id] = Date.now()

  pushLog({ module: '采集', level: 'info', msg: upstream.name + ' 采到 ' + parsed.items.length + ' 条，归一保留 ' + items.length + ' 条' })
  return { ok: true, added: items.length, failed: parsed.errors.length, items, sha256: hash }
}

/** 采集全部启用上游（串行） */
async function collectAll(cfg, upstreams, state) {
  const results = []
  const allItems = []
  for (const up of upstreams.filter(u => u.enabled !== false)) {
    try {
      const r = await collectOne(up, cfg, state)
      results.push({ upstreamId: up.id, name: up.name, ok: r.ok, added: r.added || 0, error: r.error || '' })
      if (r.items && r.items.length) allItems.push(...r.items.map(x => Object.assign({ _kind: up.kind || 'bookSource' }, x)))
    } catch (e) {
      results.push({ upstreamId: up.id, name: up.name, ok: false, error: String(e.message).slice(0, 100) })
    }
  }
  return { results, items: allItems }
}

module.exports = { collectOne, collectAll, sha256 }
