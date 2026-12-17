'use strict'
/** 离线单测：parser / dedupe / schedule / net normalize —— 不依赖网络 */

const assert = require('node:assert')
const parser = require('../src/core/parser')
const dedupe = require('../src/core/dedupe')
const schedule = require('../src/core/schedule')

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++ }
  catch (e) { console.log('  ✗ ' + name + ' → ' + e.message); fail++ }
}

console.log('parser:')
t('解析书源数组', () => {
  const r = parser.parseSourceList('[{"bookSourceUrl":"https://a.com","bookSourceName":"A"}]')
  assert.equal(r.items.length, 1)
})
t('解析包装对象 {bookSources}', () => {
  const r = parser.parseSourceList('{"bookSources":[{"bookSourceUrl":"https://a.com"}]}')
  assert.equal(r.items.length, 1)
})
t('解析 JSONL', () => {
  const r = parser.parseSourceList('{"bookSourceUrl":"https://a.com"}\n{"bookSourceUrl":"https://b.com"}')
  assert.equal(r.items.length, 2)
})
t('归一去 ## 注释', () => {
  assert.equal(parser.normalizeSourceUrl('https://a.com/s?x=1##分组'), 'https://a.com/s?x=1')
})
t('漫画版注释保留', () => {
  assert.equal(parser.normalizeSourceUrl('https://a.com#漫画版'), 'https://a.com#漫画版')
})
t('订阅源不误当书源', () => {
  assert.equal(parser.normalizeBookSource({ sourceUrl: 'https://rss.com' }), null)
})
t('书源必须有 searchUrl 或 exploreUrl', () => {
  assert.equal(parser.normalizeBookSource({ bookSourceUrl: 'https://a.com' }), null)
})

console.log('dedupe:')
t('主键去重', () => {
  const a = { bookSourceUrl: 'https://a.com', enabled: true, bookSourceGroup: '' }
  const b = { bookSourceUrl: 'https://a.com', enabled: false, bookSourceGroup: '' }
  const r = dedupe.dedupeSources([a, b], [])
  assert.equal(r.kept.length, 1)
  assert.equal(r.kept[0].enabled, true) // 启用优先
})
t('域名变体识别', () => {
  const v = dedupe.domainVariants([
    { bookSourceUrl: 'https://www.a.com/x' },
    { bookSourceUrl: 'https://a.com/y' }
  ])
  assert.equal(v.length, 1)
})

console.log('schedule:')
t('成功按间隔推进', () => {
  const p = schedule.planNext({ now: 1000, intervalHours: 24, lastRun: 1000, lastResult: { ok: true } })
  assert.equal(p.kind, 'normal')
})
t('配额耗尽等重置', () => {
  const p = schedule.planNext({ now: 1000, lastResult: { ok: false }, quota: { ok: false, resetMin: 30 } })
  assert.equal(p.kind, 'quota')
})
t('失败且代理健康短重试', () => {
  const p = schedule.planNext({ now: 1000, lastResult: { ok: false }, proxyHealthy: true })
  assert.equal(p.kind, 'retry')
})
t('失败且无代理指数退避', () => {
  const p = schedule.planNext({ now: 1000, lastResult: { ok: false, attempts: 1 }, proxyHealthy: false })
  assert.equal(p.kind, 'backoff')
})

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
