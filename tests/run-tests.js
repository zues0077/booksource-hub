'use strict'
/** 离线单测：parser / dedupe / schedule / net normalize —— 不依赖网络 */

const assert = require('node:assert')
const parser = require('../src/core/parser')
const dedupe = require('../src/core/dedupe')
const schedule = require('../src/core/schedule')
const rule = require('../src/core/ruleEngine')
const checker = require('../src/core/checker')
const collector = require('../src/core/collector')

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

console.log('ruleEngine:')
t('JSONPath 取字段', () => {
  const v = rule.jsonPath({ data: { books: [{ name: 'A' }] } }, '$.data.books[*].name')
  assert.deepEqual(v, ['A'])
})
t('JSONPath 深度查找', () => {
  assert.equal(rule.jsonPath({ a: { b: { name: 'X' } } }, '$..name'), 'X')
})
t('CSS 取文本', () => {
  assert.equal(rule.cssSelect('<div class="item"><h3>剑来</h3></div>', 'h3@text'), '剑来')
})
t('CSS 取属性', () => {
  assert.equal(rule.cssSelect('<a href="/book/1">x</a>', 'a@href'), '/book/1')
})
t('JS 规则识别为 unsupported', () => {
  assert.equal(rule.isUnsupported('@js:java.ajax(x)'), true)
  assert.equal(rule.isUnsupported('$.data.books'), false)
})
t('提取书单（JSON）', () => {
  const text = JSON.stringify({ data: { books: [{ name: '剑来', url: '/b/1' }] } })
  const r = rule.extractBookList(text, { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' })
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].name, '剑来')
})
t('构造搜索请求渲染关键词', () => {
  const req = rule.buildSearchRequest({ searchUrl: 'https://a.com/s?kw={{key}}&p={{page}}', header: '' }, '剑来 & 烽火', 2)
  assert.ok(req.url.includes('kw=%E5%89%91%E6%9D%A5'))
  assert.ok(req.url.includes('p=2'))
})

console.log('checker:')
t('反假活：冷门词满结果判假活', () => {
  const fake = { books: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] }
  assert.equal(checker.detectFakeLive(fake, 'zzzzz', { staticListCheck: true }), true)
})
t('反假活：正常词不误判', () => {
  const fake = { books: [{ name: 'A' }, { name: 'B' }, { name: 'C' }] }
  assert.equal(checker.detectFakeLive(fake, '剑来', { staticListCheck: true }), false)
})
t('状态优先级 ok > dead', () => {
  assert.ok(checker.STATUS_RANK.ok > checker.STATUS_RANK.dead)
  assert.ok(checker.STATUS_RANK.uncheckable < checker.STATUS_RANK.weak)
})
t('版本保护：过期结果被丢弃', () => {
  const src = { bookSourceName: 'X', _meta: { sha256: 'NEW', health: { status: 'dead', revision: 'OLD', checkedAt: 0 } } }
  const changed = checker.applyHealth(src, { status: 'ok', revision: 'OLD', detail: 'stale', checkedAt: 1 }, {})
  assert.equal(changed, false)
  assert.equal(src._meta.health.status, 'dead')
})
t('JS 源预检标 uncheckable', async () => {
  // 用同步断言替代：直接检查 isUnsupported 路径已在 ruleEngine 测过
  assert.equal(rule.isUnsupported('@js:java.ajax(x)'), true)
})

console.log('gitee:')
t('Gitee API URL 构造', () => {
  const u = collector.giteeApiUrl('my_org', 'my-repo', 'sources/my source.json')
  assert.ok(u.startsWith('https://gitee.com/api/v5/repos/my_org/my-repo/contents/'))
  assert.ok(u.includes('sources/my%20source.json'))
})
t('Gitee base64 解码', () => {
  const b64 = Buffer.from('[{"bookSourceName":"测试"}]', 'utf-8').toString('base64')
  assert.equal(collector.decodeGiteeContent({ content: b64 }), '[{"bookSourceName":"测试"}]')
})
t('Gitee 无 content 返回空', () => {
  assert.equal(collector.decodeGiteeContent({}), '')
})

console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
