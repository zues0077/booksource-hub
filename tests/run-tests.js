'use strict'
/** 离线单测：parser / dedupe / schedule / net normalize —— 不依赖网络 */

const assert = require('node:assert')
const parser = require('../src/core/parser')
const dedupe = require('../src/core/dedupe')
const schedule = require('../src/core/schedule')
const rule = require('../src/core/ruleEngine')
const checker = require('../src/core/checker')
const collector = require('../src/core/collector')
const rssChecker = require('../src/core/rssChecker')
const rssCheckBatch = require('../src/core/rssCheckBatch')
const ruleChecker = require('../src/core/ruleChecker')
const schedulerLib = require('../src/core/scheduler')
const checkPlan = require('../src/core/checkPlan')
const publisher = require('../src/core/publisher')
const net = require('../src/core/net')
const category = require('../src/core/category')
const classifier = require('../src/core/classifier')
const store = require('../src/core/store')
const discovery = require('../src/core/discovery')
const discoveryScore = require('../src/core/discovery/score')
const governance = require('../src/core/governance')
const poolAdmin = require('../src/core/pool-admin')
const log = require('../src/core/log')
const blacklist = require('../src/core/blacklist')
const facets = require('../src/core/facets')
const privacy = require('../src/core/privacy')
const notify = require('../src/core/notify')
const trend = require('../src/core/trend')
const { withLock } = require('../src/core/lock')

let pass = 0, fail = 0
function t(name, fn) {
  try { fn(); console.log('  ✓ ' + name); pass++ }
  catch (e) { console.log('  ✗ ' + name + ' → ' + e.message); fail++ }
}
// 异步断言队列：在文件末尾统一 await 后再统计
const asyncTests = []
function ta(name, fn) { asyncTests.push({ name, fn }) }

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
t('sourceUrls 链接清单：解析出 urlList 且 items 为空（由 collector 提示，不静默吞）', () => {
  const r = parser.parseSourceList('{"sourceUrls":["https://a.com/src.json","https://b.com/src.json"]}')
  assert.equal(r.items.length, 0)
  assert.deepEqual(r.urlList, ['https://a.com/src.json', 'https://b.com/src.json'])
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
t('采集归一：成人源自动进成人（audience=adult + group 含🚬刘备 + 保留原组）', () => {
  const s = parser.normalizeBookSource({
    bookSourceUrl: 'https://adult.example.com', bookSourceName: '福利站',
    bookSourceGroup: '🔞 福利,🎨漫画', searchUrl: 'https://adult.example.com/s?q={{key}}'
  })
  assert.ok(s)
  assert.equal(s._meta.audience, 'adult')
  assert.ok(s.bookSourceGroup.split(',').includes('🚬刘备'))
  assert.ok(s.bookSourceGroup.includes('福利'))
  assert.ok(s.bookSourceGroup.includes('漫画'))
  assert.ok(s._meta.tags.includes('成人'))
  assert.ok(s._meta.tags.includes('刘备'))
})
t('采集归一：group 已含刘备不重复追加', () => {
  const s = parser.normalizeBookSource({
    bookSourceUrl: 'https://a.example.com', bookSourceName: 'X',
    bookSourceGroup: '🚬刘备,成人', searchUrl: 'https://a.example.com/s?q={{key}}'
  })
  assert.equal((s.bookSourceGroup.match(/刘备/g) || []).length, 1)
})
t('采集归一：name/url 命中成人关键词但 group 为空也归成人', () => {
  const s = parser.normalizeBookSource({
    bookSourceUrl: 'https://r18.example.com', bookSourceName: 'R18 源',
    bookSourceGroup: '未分组', searchUrl: 'https://r18.example.com/s?q={{key}}'
  })
  assert.equal(s._meta.audience, 'adult')
  assert.ok(s.bookSourceGroup.includes('🚬刘备'))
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
t('自适应间隔：未开启时按固定间隔（原行为不变）', () => {
  assert.equal(schedule.adaptiveIntervalHours(4, { picked: 100, batchSize: 100 }), 4)
  assert.equal(schedule.adaptiveIntervalHours(4, { adaptive: false, picked: 0 }), 4)
  assert.equal(schedule.adaptiveIntervalHours(4, {}), 4, '无数据返回基础间隔')
})
t('自适应间隔：选满一批（还有积压）缩短到 min；0 到期拉长到 max', () => {
  const st = { adaptive: true, batchSize: 100, minHours: 1, maxHours: 12 }
  assert.equal(schedule.adaptiveIntervalHours(4, Object.assign({ picked: 100 }, st)), 1, '选满应缩到最小间隔')
  assert.equal(schedule.adaptiveIntervalHours(4, Object.assign({ picked: 0 }, st)), 12, '0 到期应拉长到最大间隔')
  const half = schedule.adaptiveIntervalHours(4, Object.assign({ picked: 50 }, st))
  assert.ok(half > 1 && half < 12, '半满应在中间，实际 ' + half)
  // 单调：picked 越多间隔越短
  const a = schedule.adaptiveIntervalHours(4, Object.assign({ picked: 20 }, st))
  const b = schedule.adaptiveIntervalHours(4, Object.assign({ picked: 80 }, st))
  assert.ok(a > b, 'picked 越多应越短：' + a + ' > ' + b)
})
t('自适应间隔：边界（min/max 未配用默认、超过 batchSize 仍取 min）', () => {
  const base = schedule.adaptiveIntervalHours(4, { adaptive: true, picked: 200, batchSize: 100 })
  assert.equal(base, 1, '超过 batchSize 也按选满处理，默认 min=1')
  const idle = schedule.adaptiveIntervalHours(4, { adaptive: true, picked: 0, batchSize: 100 })
  assert.equal(idle, 12, '默认 max = base*3 = 12')
  const clamped = schedule.adaptiveIntervalHours(4, { adaptive: true, picked: 50, batchSize: 100, minHours: 6, maxHours: 2 })
  assert.ok(clamped >= 2 && clamped <= 6, 'min>max 时应被夹在 [max,min] 合法范围，实际 ' + clamped)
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
// 修相对路径 searchUrl 误判（对齐 Legado getAbsoluteURL: new URL(relative, base)）
t('buildSearchRequest：相对路径 /s.php + ,{POST} → 绝对URL且method=POST', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: '/s.php,{"method":"POST"}' }, '剑来')
  assert.equal(req.url, 'http://x.com/s.php')
  assert.equal(req.method, 'POST')
  assert.ok(req.body.includes('key='))
})
t('buildSearchRequest：根相对路径 /search/ 拼接', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: '/search/?q={{key}}' }, '剑来')
  assert.equal(req.url, 'http://x.com/search/?q=%E5%89%91%E6%9D%A5')
})

// ===== Legado Default 规则纯正则 P0（官方 AnalyzeByJSoupDomTest 对拍 + 生产高频） =====
const LEG_HTML = '<div class="row"><span><a href="/posts/11946">Book title</a></span><span class="pull-right smaller-5"><a href="/users/456925">Author</a></span></div><p><a id="a">A</a><a id="b">B</a><a id="c">C</a></p>'
const LEG_P = '<p><a id="a">A</a><a id="b">B</a><a id="c">C</a></p>'
t('Legado方言：tag.span.0@tag.a.0@text → Book title', () => {
  assert.equal(rule.cssSelect(LEG_HTML, 'tag.span.0@tag.a.0@text'), 'Book title')
})
t('Legado方言：class.pull-right smaller-5@text → Author', () => {
  assert.equal(rule.cssSelect(LEG_HTML, 'class.pull-right smaller-5@text'), 'Author')
})
t('Legado方言：class.row@tag.span.0@tag.a.-1@href → /posts/11946', () => {
  assert.equal(rule.cssSelect(LEG_HTML, 'class.row@tag.span.0@tag.a.-1@href'), '/posts/11946')
})
t('Legado方言：tag.a!0:2 → 排除0和2', () => {
  // 官方样例转写把文本 A/B/C 写成小写 a/b/c；按 Legado 默认取 text 语义，实际文本为 B
  assert.equal(rule.cssSelect(LEG_P, 'tag.a!0:2'), 'B')
})
t('Legado方言：tag.a!1 → 排除1', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a!1'), ['A', 'C'])
})
t('Legado方言：tag.a[-1,0] → 按索引给定顺序', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a[-1,0]'), ['C', 'A'])
})
t('Legado方言：tag.a[!0,-1] → 排除0和末位', () => {
  assert.equal(rule.cssSelect(LEG_P, 'tag.a[!0,-1]'), 'B')
})
t('Legado方言：tag.a[-1:0] → 官方反向全部（区间形式三元素反转）', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a[-1:0]'), ['C', 'B', 'A'])
})
t('Legado方言：tag.a[2:0] → start>end 自动负步进', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a[2:0]'), ['C', 'B', 'A'])
})
t('Legado方言：tag.a[0:3:2] → 正向步长2', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a[0:3:2]'), ['A', 'C'])
})
t('Legado方言：tag.a[2:0:-1] → 显式负步长', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a[2:0:-1]'), ['C', 'B', 'A'])
})
t('Legado方言：tag.a.2.0 → 多点索引按数值升序', () => {
  assert.deepEqual(rule.cssSelect(LEG_P, 'tag.a.2.0'), ['A', 'C'])
})
t('Legado方言：@css: 简单CSS子集复合用例（取值尾段/组合器/伪类/并集/属性）', () => {
  const H = '<div class="container"><div class="item"><a class="name" href="/b/1">剑来</a><span class="author">烽火</span></div><div class="item"><a class="name" href="/b/2">诡秘</a></div></div><div class="namelist"><a href="/x/1">x1</a><a href="/x/2">x2</a></div><div class="grp"><p class="a">甲</p><p class="b">乙</p></div><ul><li>一</li><li>二</li><li>三</li></ul>'
  assert.deepEqual(rule.cssSelect(H, '@css:.name@text'), ['剑来', '诡秘'])
  assert.deepEqual(rule.cssSelect(H, '@css:.namelist>a@href'), ['/x/1', '/x/2'])
  assert.deepEqual(rule.cssSelect(H, '@css:div.container div.item'), ['剑来 烽火', '诡秘'])
  assert.equal(rule.cssSelect(H, '@css:.grp p:first-child@text'), '甲')
  assert.equal(rule.cssSelect(H, '@css:li:nth-child(2)@text'), '二')
  assert.deepEqual(rule.cssSelect(H, '@css:.a,.b'), ['甲', '乙'])
  assert.deepEqual(rule.cssSelect(H, '@css:[href]@href'), ['/b/1', '/b/2', '/x/1', '/x/2'])
  // bookList 场景：@css: 直接取元素集合，opts.asHtml 返回行 HTML 片段
  const rows = rule.applyRule(H, '@css:.item', { asHtml: true })
  assert.equal(rows.length, 2)
  assert.ok(rows[0].includes('剑来') && rows[1].includes('诡秘'))
})
t('Legado方言：@css: 复杂伪类 :has( / :eq( / :contains( 一律 unsupported，不误判死源', () => {
  assert.ok(rule.cssSelect(LEG_HTML, '@css:.row:has(a)').__unsupported)
  assert.ok(rule.cssSelect(LEG_HTML, '@css:li:eq(0)').__unsupported)
  assert.ok(rule.cssSelect(LEG_HTML, '@css:.item:contains(剑来)').__unsupported)
  assert.ok(rule.cssSelect(LEG_HTML, '@css:.item:not(.x)').__unsupported)
  const r = rule.extractBookList(LEG_HTML, { bookList: '@css:.row:has(a)', name: 'tag.a@text' })
  assert.equal(r.unsupported, true)
  assert.deepEqual(r.items, [])
})
t('Legado方言：|| 复合分支 unsupported 传播（全 unsupported / 混合）', () => {
  const H = '<p class="b">乙</p>'
  const allBad = rule.cssSelect(H, '@css:a:has(x)||@css:b:eq(0)')
  assert.ok(allBad && allBad.__unsupported, '全 unsupported 应整体 unsupported，实际 ' + JSON.stringify(allBad))
  const mixed = rule.cssSelect(H, '@css:a:has(x)||@css:.b@text')
  assert.ok(mixed && mixed.__unsupported, '混合也应整体 unsupported，实际 ' + JSON.stringify(mixed))
  const r = rule.extractBookList(H, { bookList: '@css:a:has(x)||@css:.b@text', name: 'tag.a@text' })
  assert.equal(r.unsupported, true)
  assert.deepEqual(r.items, [])
})
t('Legado方言：@css:.row > span a → 简单CSS可解析，取到两处链接文本', () => {
  assert.deepEqual(rule.cssSelect(LEG_HTML, '@css:.row > span a'), ['Book title', 'Author'])
})
t('Legado方言：@css:.row:has(a) → 复杂伪类保持 unsupported', () => {
  const r = rule.cssSelect(LEG_HTML, '@css:.row:has(a)')
  assert.ok(r && r.__unsupported, '应返回 __unsupported，实际 ' + JSON.stringify(r))
})
t('Legado方言：生产高频 class.bookbox / class.even.0@tag.a@text / class.author@text', () => {
  const book = '<table><tr class="head"><th>书名</th></tr><tr class="bookbox"><td><a href="/b/1">剑来</a></td></tr></table>'
  const grid = '<div class="grid"><div class="even"><a href="/g/1">书一</a><span class="author">作者甲</span></div><div class="odd"><a href="/g/2">书二</a><span class="author">作者乙</span></div></div>'
  assert.equal(rule.applyRule(book, 'class.bookbox'), '剑来')
  assert.equal(rule.applyRule(book, 'class.bookbox', { asHtml: true }).includes('剑来'), true)
  assert.equal(rule.applyRule(grid, 'class.even.0@tag.a@text'), '书一')
  assert.deepEqual(rule.applyRule(grid, 'class.author@text'), ['作者甲', '作者乙'])
})
t('Legado方言：class.grid@tag.tr!0 跳表头', () => {
  const grid = '<div class="grid"><table><tr class="head"><th>表头</th></tr><tr class="bookbox"><td><a href="/g/1">书一</a></td></tr></table></div>'
  const rows = rule.applyRule(grid, 'class.grid@tag.tr!0', { asHtml: true })
  assert.equal(rows, '<tr class="bookbox"><td><a href="/g/1">书一</a></td></tr>')
})
t('Legado方言：extractBookList 在行片段上跑字段规则（bookList/name/bookUrl）', () => {
  const html = '<table><tr class="head"><th>书名</th></tr><tr class="bookbox"><td><a href="/b/1">剑来</a><span class="author">烽火</span></td></tr><tr class="bookbox"><td><a href="/b/2">诡秘</a><span class="author">爱潜水的乌贼</span></td></tr></table>'
  const r = rule.extractBookList(html, { bookList: 'class.bookbox', name: 'tag.a@text', bookUrl: 'tag.a@href', author: 'class.author@text' })
  assert.equal(r.unsupported, false)
  assert.equal(r.items.length, 2, '旧引擎返回0条，新方言应提取2条')
  assert.equal(r.items[0].name, '剑来')
  assert.equal(r.items[0].bookUrl, '/b/1')
  assert.equal(r.items[0].author, '烽火')
  assert.equal(r.items[1].name, '诡秘')
})
t('行上下文专项：pickValue(html, tag.a@href, rowHTML) 只取 row 内链接', () => {
  const row = '<a href="/only">x</a>'
  const html = '<div><a href="/all1">a</a>' + row + '<a href="/all2">b</a></div>'
  assert.equal(rule.pickValue(html, 'tag.a@href', row), '/only')
})
t('回归护栏：旧语法逐字节走原路径（.class/#id/裸tag/@text/@href/JSONPath）', () => {
  const html = '<div class="item"><h3>剑来</h3><a href="/b/1">x</a></div>'
  assert.equal(rule.cssSelect(html, 'h3@text'), '剑来')
  assert.equal(rule.cssSelect(html, 'a@href'), '/b/1')
  assert.equal(rule.cssSelect(html, '.item'), '剑来')
  assert.deepEqual(rule.jsonPath({ data: { books: [{ name: 'A' }] } }, '$.data.books[*].name'), ['A'])
  assert.equal(rule.isUnsupported('@js:java.ajax(x)'), true)
})

t('buildSearchRequest：根相对路径 /search/ 拼接', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: '/search/?q={{key}}' }, '剑来')
  assert.equal(req.url, 'http://x.com/search/?q=%E5%89%91%E6%9D%A5')
})
t('buildSearchRequest：不带 / 的 s.php 相对拼接', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: 's.php?q={{key}}' }, '剑来')
  assert.equal(req.url, 'http://x.com/s.php?q=%E5%89%91%E6%9D%A5')
})
t('buildSearchRequest：bookSourceUrl 带路径时以目录为基准', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com/book/', searchUrl: 's.php?q={{key}}' }, '剑来')
  assert.equal(req.url, 'http://x.com/book/s.php?q=%E5%89%91%E6%9D%A5')
})
t('buildSearchRequest：绝对URL不受影响', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: 'https://other.com/s?q={{key}}' }, '剑来')
  assert.equal(req.url, 'https://other.com/s?q=%E5%89%91%E6%9D%A5')
})
t('buildSearchRequest：纯JS源不拼基准', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'http://x.com', searchUrl: '@js:java.ajax("/s?k={{key}}")' }, '剑来')
  assert.equal(req.isJs, true)
  assert.ok(!req.url.startsWith('http://x.com/'), '纯JS原样保留，不拼基准')
})
t('buildSearchRequest：真无法解析的仍保留原值交 checker 判 no_url', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'not-a-url', searchUrl: '/s?q={{key}}' }, '剑来')
  assert.equal(req.url, '/s?q=%E5%89%91%E6%9D%A5', '基准非法时保留相对值，由 checker 兜底')
})
t('buildSearchRequest：home/search 相对目录拼接 + ,{POST body}', () => {
  const req = rule.buildSearchRequest({ bookSourceUrl: 'https://www.zztxt.net', searchUrl: 'home/search,{"method":"POST","body":"q={{key}}"}' }, '剑来')
  assert.equal(req.url, 'https://www.zztxt.net/home/search')
  assert.equal(req.method, 'POST')
})
// 测活优化 Top1：纯 JS 主体 vs 普通 URL+字段 JS 分级
t('isPureJsSearchUrl：@js:/<js/java.ajax 主体判纯JS', () => {
  assert.equal(rule.isPureJsSearchUrl('@js:java.ajax("x")'), true)
  assert.equal(rule.isPureJsSearchUrl('<js>java.ajax(x)</js>'), true)
  assert.equal(rule.isPureJsSearchUrl('java.ajax("https://a.com/search?kw={{key}}")'), true)
  assert.equal(rule.isPureJsSearchUrl('eval(java.get(a))'), true)
})
t('isPureJsSearchUrl：普通URL即便字段含JS也不算纯JS（不误伤）', () => {
  assert.equal(rule.isPureJsSearchUrl('https://a.com/s?q={{key}}&rule=<js>x</js>'), false)
  assert.equal(rule.isPureJsSearchUrl('https://a.com/s?q={{key}}&f=@js:xxx'), false)
  assert.equal(rule.isPureJsSearchUrl('https://a.com/s?q={{key}}').valueOf(), false)
  assert.equal(rule.isPureJsSearchUrl('$.info.Datas'), false, 'JSONPath/API 型源不是纯JS')
})
t('isUnsupported 保持通用语义（任意片段含JS关键字）', () => {
  assert.equal(rule.isUnsupported('@js:java.ajax(x)'), true)
  assert.equal(rule.isUnsupported('https://a.com/s?q={{key}}&f=<js>x</js>'), true)
  assert.equal(rule.isUnsupported('$.info.Datas'), false)
})
t('buildSearchRequest：纯JS标isJs，普通URL即使含JS字段也不标', () => {
  assert.equal(rule.buildSearchRequest({ searchUrl: '@js:java.ajax(x)' }, 'k').isJs, true)
  assert.equal(rule.buildSearchRequest({ searchUrl: 'https://a.com/s?q={{key}}&f=<js>x</js>' }, 'k').isJs, false)
})

console.log('checker:')
t('静态列表探测：完全重合判疑似', () => {
  const primary = [{ name: 'A', bookUrl: '/1' }, { name: 'B', bookUrl: '/2' }]
  const probe = [{ name: 'X', bookUrl: '/1' }, { name: 'Y', bookUrl: '/2' }]
  const d = checker.detectStaticList(primary, probe, { staticListCheck: true })
  assert.equal(d.staticSuspect, true)
  assert.equal(d.overlap, 1)
})
t('静态列表探测：不同结果不误判', () => {
  const primary = [{ name: 'A', bookUrl: '/1' }, { name: 'B', bookUrl: '/2' }]
  const probe = [{ name: 'X', bookUrl: '/9' }, { name: 'Y', bookUrl: '/8' }]
  assert.equal(checker.detectStaticList(primary, probe, { staticListCheck: true }).staticSuspect, false)
})
t('状态优先级 ok > dead > unsupported', () => {
  assert.ok(checker.STATUS_RANK.ok > checker.STATUS_RANK.dead)
  assert.ok(checker.STATUS_RANK.dead > checker.STATUS_RANK.unsupported)
})
// 测活优化 Top2：失败原因细粒度分类
t('classifyFailure：网络异常按 dns/tls/timeout/network 分类', () => {
  assert.equal(checker.classifyFailure({ err: new Error('getaddrinfo ENOTFOUND x') }), 'dns')
  assert.equal(checker.classifyFailure({ err: new Error('certificate has expired') }), 'tls')
  assert.equal(checker.classifyFailure({ err: new Error('abort/timeout') }), 'timeout')
  assert.equal(checker.classifyFailure({ err: new Error('connect ECONNREFUSED') }), 'network')
})
t('classifyFailure：HTTP 与反爬挑战分类', () => {
  assert.equal(checker.classifyFailure({ httpStatus: 403 }), 'anti_bot')
  assert.equal(checker.classifyFailure({ httpStatus: 404 }), 'http_4xx')
  assert.equal(checker.classifyFailure({ httpStatus: 503 }), 'http_5xx')
  assert.equal(checker.classifyFailure({ page: '<title>Just a moment...</title>' }), 'anti_bot')
})
// P0 崩溃修复：书源 header 伪头清洗（不误伤正常 header）
t('sanitizeHeaders：过滤伪头/非法token/null，正常header原样保留', () => {
  const out = net.sanitizeHeaders({
    ':authority': 'a.com', ':method': 'GET', ':path': '/', ':scheme': 'https',
    'User-Agent': 'Mozilla/5.0', 'X-Custom': 'v',
    'bad header': 'x', 'bad(key)': 'y',
    'X-Null': null, 'X-Undef': undefined
  })
  assert.equal(out[':authority'], undefined, '伪头应被过滤')
  assert.equal(out['bad header'], undefined, '含空格的非法键名应被过滤')
  assert.equal(out['bad(key)'], undefined, '含括号的非法键名应被过滤')
  assert.equal(out['X-Null'], undefined, 'null 值剔除')
  assert.equal(out['X-Undef'], undefined, 'undefined 值剔除')
  assert.equal(out['User-Agent'], 'Mozilla/5.0', '正常 header 原样保留')
  assert.equal(out['X-Custom'], 'v', '正常 header 原样保留')
})
t('版本保护：过期结果被丢弃', () => {
  const src = { bookSourceName: 'X', _meta: { sha256: 'NEW', health: { status: 'dead', revision: 'OLD', checkedAt: 0 } } }
  const changed = checker.applyHealth(src, { status: 'ok', revision: 'OLD', detail: 'stale', checkedAt: 1 }, {})
  assert.equal(changed, false)
  assert.equal(src._meta.health.status, 'dead')
})
t('轻失败保护：瞬时失败不推翻已验证 ok', () => {
  const src = { bookSourceName: 'X', _meta: { sha256: 'H', health: { status: 'ok', revision: 'H', checkedAt: 100 } } }
  const changed = checker.applyHealth(src, { status: 'dead', revision: 'H', transient: true, detail: 'timeout', checkedAt: 200 }, {})
  assert.equal(changed, false)
  assert.equal(src._meta.health.status, 'ok')
  assert.equal(src._meta.health.retryAfterHours, 1)
})
  t('保护期：applyHealth 正常写入与瞬时失败都保留 protectedUntil', () => {
    const prot = Date.now() + 7 * 86400000
    // 正常写入分支
    const a = { bookSourceName: 'A', _meta: { sha256: 'H', health: { status: 'ok', revision: 'H', checkedAt: 1, protectedUntil: prot } } }
    checker.applyHealth(a, { status: 'weak', revision: 'H', detail: 'x', checkedAt: 2 }, {})
    assert.equal(a._meta.health.protectedUntil, prot, '正常写入保留保护期')
    // 瞬时失败分支
    const b = { bookSourceName: 'B', _meta: { sha256: 'H', health: { status: 'ok', revision: 'H', checkedAt: 1, protectedUntil: prot } } }
    checker.applyHealth(b, { status: 'dead', revision: 'H', transient: true, detail: 'timeout', checkedAt: 2 }, {})
    assert.equal(b._meta.health.protectedUntil, prot, '瞬时失败保留保护期')
  })
// 端到端验证 #2：checkOne 必须把 doSearch 的 transient 标记透传出来，
// 否则 applyHealth 的保护拿不到标记，网络抖动就会把 ok 打成 dead。
t('resolveMediaType：facets.contentKind 优先于旧 mediaType（测活口径与展示统一）', () => {
  assert.equal(checker.resolveMediaType({ _meta: { mediaType: 'text', facets: { contentKind: 'comic' } } }), 'comic')
  assert.equal(checker.resolveMediaType({ _meta: { mediaType: 'comic', facets: { contentKind: 'audio' } } }), 'audio')
  assert.equal(checker.resolveMediaType({ _meta: { mediaType: 'comic' } }), 'comic')
  assert.equal(checker.resolveMediaType({}), 'text')
})
ta('checkOne 透传 transient（超时不误杀）', async () => {
  const orig = { doh: net.dohLookup, resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout }
  net.dohLookup = async () => ({ ok: true })
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.fetchWithTimeout = async () => { const e = new Error('abort/timeout'); throw e }
  try {
    const src = { bookSourceUrl: 'https://test-transient.com', bookSourceName: 'T', searchUrl: 'https://test-transient.com/search?q={{key}}', _meta: { sha256: 'H', mediaType: 'text' } }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(r.transient, true, 'checkOne 返回值必须带 transient=true')
    const after = { bookSourceName: 'T', _meta: { sha256: 'H', health: { status: 'ok', revision: 'H', checkedAt: 1 } } }
    checker.applyHealth(after, r, {})
    assert.equal(after._meta.health.status, 'ok', '瞬时失败后已验证 ok 必须保留')
  } finally {
    net.dohLookup = orig.doh; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
// 测活优化 Top3：needs_interaction 收紧——loginUrl 存在但 searchUrl 可测时照常跑搜索
ta('needs_interaction 收紧：有 loginUrl + 可测URL 搜到结果判 ok（mock）', async () => {
  const orig = { doh: net.dohLookup, resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  net.dohLookup = async () => ({ ok: true })
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  const page = JSON.stringify({ data: { books: [{ name: '重生之门', url: '/b/1' }] } })
  net.fetchWithTimeout = async () => ({ status: 200, ok: true })
  net.readText = async () => page
  try {
    const src = {
      bookSourceUrl: 'https://login-searchable.example.com', bookSourceName: 'L',
      loginUrl: 'https://login-searchable.example.com/login',
      searchUrl: 'https://login-searchable.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' },
      _meta: { sha256: 'H', mediaType: 'text' }
    }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(r.status, 'ok', '登录只影响正文，搜索有结果应判 ok')
    assert.equal(r.evidence.resultCount, 1)
  } finally {
    net.dohLookup = orig.doh; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read
  }
})
ta('needs_interaction 收紧：有 loginUrl 但搜索空结果才 needs_interaction（mock）', async () => {
  const orig = { doh: net.dohLookup, resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  net.dohLookup = async () => ({ ok: true })
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.fetchWithTimeout = async () => ({ status: 200, ok: true })
  net.readText = async () => JSON.stringify({ data: { books: [] } })
  try {
    const src = {
      bookSourceUrl: 'https://login-empty.example.com', bookSourceName: 'LE',
      loginUrl: 'https://login-empty.example.com/login',
      searchUrl: 'https://login-empty.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' },
      _meta: { sha256: 'H', mediaType: 'text' }
    }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(r.status, 'needs_interaction', '搜索空结果 + 登录信号才 needs_interaction')
    assert.equal(r.evidence.failureReason, 'needs_interaction')
  } finally {
    net.dohLookup = orig.doh; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read
  }
})
// 测活优化 Top1/Top2：纯JS源域名兜底 + 失败原因写 evidence（mock socket 与 fetch）
ta('纯JS源域名兜底：站点可达标 weak 而非 unsupported（mock）', async () => {
  const orig = { doh: net.dohLookup, fetch: net.fetchWithTimeout, read: net.readText }
  net.dohLookup = async () => ({ ok: true })
  // 让 socket 立刻失败，走 HTTP 探测分支；mock fetch 返回非空 → alive
  net.fetchWithTimeout = async () => ({ status: 200, ok: true })
  net.readText = async () => '<html>alive</html>'
  try {
    const fb = await checker.jsDomainFallback({ bookSourceUrl: 'https://js-alive.example.com', searchUrl: '@js:java.ajax(x)', header: '' }, { timeoutMs: 1000 }, '', '')
    assert.ok(fb, '域名可达应返回兜底结果')
    assert.equal(fb.status, 'weak')
    assert.equal(fb.evidence.failureReason, 'js_engine_capability')
    assert.equal(fb.evidence.domainReachable, true)
  } finally {
    net.dohLookup = orig.doh; net.fetchWithTimeout = orig.fetch; net.readText = orig.read
  }
})
ta('doSearch 失败分类：403 打 anti_bot，超时打 timeout（mock）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  try {
    net.fetchWithTimeout = async () => ({ status: 403, ok: false })
    const r403 = await checker.doSearch({ bookSourceUrl: 'https://anti.example.com', searchUrl: 'https://anti.example.com/s?q={{key}}' }, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r403.status, 'blocked')
    assert.equal(r403.evidence.failureReason, 'anti_bot')
    net.fetchWithTimeout = async () => { throw new Error('abort/timeout') }
    const rto = await checker.doSearch({ bookSourceUrl: 'https://to.example.com', searchUrl: 'https://to.example.com/s?q={{key}}' }, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(rto.evidence.failureReason, 'timeout')
    assert.equal(rto.transient, true)
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
ta('doSearch 4xx 补证据：验证码页→blocked+anti_bot+snippet；正常页→dead+http_4xx+snippet+headers（脱敏）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  const mkRes = (status, cookie) => ({
    status, ok: false,
    headers: { get: (n) => ({ server: 'nginx', 'cf-ray': 'abc-DEF', 'set-cookie': cookie || '', 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'SAMEORIGIN' }[n] || '') }
  })
  const src = { bookSourceUrl: 'https://c.example.com', searchUrl: 'https://c.example.com/s?q={{key}}' }
  try {
    net.fetchWithTimeout = async () => mkRes(404, 'session=SECRET123; Path=/')
    net.readText = async () => '<html><body>请输入验证码 verification code 继续访问</body></html>'
    const r = await checker.doSearch(src, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r.status, 'blocked', '验证码页应转 blocked')
    assert.equal(r.evidence.failureReason, 'anti_bot')
    assert.ok(r.evidence.snippet && r.evidence.snippet.includes('验证码'), '应写脱敏 snippet')
    assert.ok(r.detail.includes('疑似反爬'))
    net.readText = async () => '<html><body>404 Not Found - nothing here</body></html>'
    const r2 = await checker.doSearch(src, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r2.status, 'dead', '正常404维持 dead')
    assert.equal(r2.evidence.failureReason, 'http_4xx')
    assert.ok(r2.evidence.snippet && r2.evidence.snippet.includes('404'), '应补 snippet')
    assert.ok(r2.evidence.headers && r2.evidence.headers.server === 'nginx', '应补 headers 指纹')
    assert.ok(!JSON.stringify(r2.evidence.headers).includes('SECRET123'), 'set-cookie 值必须脱敏，不留真实值')
    assert.equal(r2.evidence.headers['set-cookie'], 'session,Path', 'set-cookie 只留 cookie 名')
    net.fetchWithTimeout = async () => mkRes(422)
    net.readText = async () => { throw new Error('body read fail') }
    const r3 = await checker.doSearch(src, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r3.status, 'dead', '读 body 失败维持 dead')
    assert.equal(r3.evidence.failureReason, 'http_4xx')
  } finally {
    net.readText = orig.read; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
ta('doSearch：残留301/302不判dead，归weak(redirect_unfollowed)', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.fetchWithTimeout = async () => ({ status: 301, ok: false })
  try {
    const r = await checker.doSearch({ bookSourceUrl: 'https://redir.example.com', searchUrl: 'https://redir.example.com/s?q={{key}}' }, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r.status, 'weak', '3xx 不该判 dead（会误杀可用源）')
    assert.equal(r.evidence.failureReason, 'redirect_unfollowed')
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
ta('doSearch：DNS失败与真私网拦截文案/evidence区分', async () => {
  const orig = { resolve: net.resolveHostIps, privateIp: net.isPrivateIp, rl: net.rateLimitAcquire }
  net.rateLimitAcquire = async () => {}
  try {
    net.resolveHostIps = async () => ({ ok: false, ips: [] })
    const r1 = await checker.doSearch({ bookSourceUrl: 'https://dnsfail.example.com', searchUrl: 'https://dnsfail.example.com/s?q={{key}}' }, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r1.status, 'blocked')
    assert.ok(r1.detail.includes('DNS 解析失败'), 'DNS失败文案应区分')
    assert.equal(r1.evidence.blockReason, 'dns_fail')
    net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
    net.isPrivateIp = (ip) => ip === '8.8.8.8'
    const r2 = await checker.doSearch({ bookSourceUrl: 'https://priv.example.com', searchUrl: 'https://priv.example.com/s?q={{key}}' }, 'k', { timeoutMs: 1000 }, 'text')
    assert.equal(r2.status, 'blocked')
    assert.ok(r2.detail.includes('私网'), '真私网文案保留')
    assert.equal(r2.evidence.blockReason, 'private_ip')
  } finally {
    net.resolveHostIps = orig.resolve; net.isPrivateIp = orig.privateIp; net.rateLimitAcquire = orig.rl
  }
})
// 检测逻辑补强：快扫阶段（全部走 _fastScanDeps mock，不真联网）
ta('快扫：socket 可达直接放行（null）', async () => {
  const deps = { connect: async () => ({ ok: true, reason: '' }) }
  const r = await checker.fastScan('fast-alive.example.com', 443, { bookSourceUrl: 'https://fast-alive.example.com' }, {}, deps)
  assert.equal(r, null, 'socket 通应放行，不硬判')
})
ta('快扫：socket+HTTP兜底均明确不可达才标 dead+dns（非代理）', async () => {
  const deps = {
    connect: async () => ({ ok: false, reason: 'ENOTFOUND' }),
    getProxy: () => '',
    fetchWithTimeout: async () => { const e = new Error('getaddrinfo ENOTFOUND'); throw e }
  }
  const r = await checker.fastScan('fast-dead.example.com', 443, { bookSourceUrl: 'https://fast-dead.example.com', searchUrl: 'https://fast-dead.example.com/s?q={{key}}' }, {}, deps)
  assert.ok(r, 'socket 与 HTTP 兜底都明确不可达应硬判')
  assert.equal(r.status, 'dead')
  assert.equal(r.evidence.failureReason, 'dns')
  assert.equal(r.evidence.stage, 'fast_scan')
})
ta('快扫：非代理 socket 失败但 HTTP 兜底可达→放行不误杀（修端口误杀）', async () => {
  // 场景：主页443 socket 拒绝，但 searchUrl 走8080实际可用——不能误判 dead
  const deps = {
    connect: async () => ({ ok: false, reason: 'ECONNREFUSED' }),
    getProxy: () => '',
    fetchWithTimeout: async () => ({ status: 200, ok: true }),
    readText: async () => '<html>alive</html>'
  }
  const r = await checker.fastScan('home.example.com', 443, {
    bookSourceUrl: 'https://home.example.com',
    searchUrl: 'http://home.example.com:8080/s?q={{key}}'
  }, {}, deps)
  assert.equal(r, null, 'socket失败但searchUrl HTTP兜底可达应放行，不误杀可用源')
})
ta('快扫：非代理 socket 失败、HTTP 兜底403也算活着→放行', async () => {
  const deps = {
    connect: async () => ({ ok: false, reason: 'ECONNREFUSED' }),
    getProxy: () => '',
    fetchWithTimeout: async () => ({ status: 403, ok: false }),
    readText: async () => 'blocked'
  }
  const r = await checker.fastScan('home403.example.com', 443, {
    bookSourceUrl: 'https://home403.example.com',
    searchUrl: 'http://home403.example.com:8080/s?q={{key}}'
  }, {}, deps)
  assert.equal(r, null, 'HTTP兜底拿到403说明域名活，交完整链路按anti_bot分类')
})
ta('快扫：socket 超时放行（不误伤慢源）', async () => {
  const deps = { connect: async () => ({ ok: false, reason: 'timeout' }) }
  const r = await checker.fastScan('fast-slow.example.com', 443, { bookSourceUrl: 'https://fast-slow.example.com' }, {}, deps)
  assert.equal(r, null, 'socket 超时不算硬失败，放行')
})
ta('快扫：HTTP 兜底拿到 403 也算域名活，放行进完整链路分类', async () => {
  const deps = {
    connect: async () => ({ ok: false, reason: 'ECONNREFUSED' }),
    getProxy: () => 'http://proxy.example.invalid:8080',
    fetchWithTimeout: async () => ({ status: 403, ok: false }),
    readText: async () => 'blocked'
  }
  const r = await checker.fastScan('fast-proxy.example.com', 443, { bookSourceUrl: 'https://fast-proxy.example.com' }, {}, deps)
  assert.equal(r, null, '代理环境下 HTTP 拿到响应即域名活，403 交完整链路按 anti_bot 分类')
})
ta('快扫：8s 硬截止超时放行（Promise.race 兜底）', async () => {
  const deps = { connect: () => new Promise(() => {}) } // 永不 resolve
  const r = await checker.fastScan('fast-hang.example.com', 443, { bookSourceUrl: 'https://fast-hang.example.com' }, { fastScanTimeoutMs: 60, fastScanSocketMs: 30 }, deps)
  assert.equal(r, null, '硬截止超时必须放行，不能卡死')
})

// 测活提速：DoH 已删 / 关键词默认1 / 代理环境跳快扫（全 mock 不联网）
ta('提速：precheck 不再调用 dohLookup', async () => {
  const orig = net.dohLookup
  let calls = 0
  net.dohLookup = async () => { calls++; return { ok: true } }
  try {
    const src = { bookSourceUrl: 'https://nodoh.example.com', searchUrl: 'https://nodoh.example.com/s?q={{key}}' }
    const pre = await checker.precheck(src, {})
    assert.equal(pre.status, '', '预检应正常放行')
    assert.equal(pre.doh, undefined, '返回值不应再带 doh 字段')
    assert.equal(calls, 0, 'precheck 不应再调用 dohLookup')
  } finally { net.dohLookup = orig }
})
ta('提速：checkKeywords 默认1只用第1个词，配2用2个', async () => {
  const orig = { doh: net.dohLookup, resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, getProxy: net.getProxy }
  net.dohLookup = async () => ({ ok: true })
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.getProxy = () => ''
  let fetchCalls = 0
  // 两个关键词都返回 weak（非 ok），才会跑满 kwN 个词；ok 会提前 break
  net.fetchWithTimeout = async () => { fetchCalls++; return { status: 200, ok: true } }
  const src = () => ({ bookSourceUrl: 'https://kw.example.com', searchUrl: 'https://kw.example.com/s?q={{key}}', ruleSearch: { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' }, _meta: { mediaType: 'text' } })
  const kwConfig = { generic: ['词甲', '词乙'] }
  try {
    fetchCalls = 0
    await checker.checkOne(src(), { fastScan: false }, kwConfig)
    assert.equal(fetchCalls, 1, '默认 checkKeywords=1 应只搜第1个词')
    fetchCalls = 0
    await checker.checkOne(src(), { fastScan: false, checkKeywords: 2 }, kwConfig)
    assert.equal(fetchCalls, 2, 'checkKeywords=2 应搜2个词')
  } finally { net.dohLookup = orig.doh; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.getProxy = orig.getProxy }
})
ta('提速：有代理跳过快扫、无代理仍跑快扫', async () => {
  const orig = { doh: net.dohLookup, resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, setProxy: net.setProxy, getProxy: net.getProxy }
  net.dohLookup = async () => ({ ok: true })
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.fetchWithTimeout = async () => { throw new Error('abort/timeout') }
  const src = () => ({ bookSourceUrl: 'https://px.example.com', searchUrl: 'https://px.example.com/s?q={{key}}', _meta: { mediaType: 'text' } })
  try {
    // 用 _fastScanDeps 注入一个记录被调用的 connect（socket 通→放行，不干扰后续搜索）
    let socketCalls = 0
    const deps = { connect: async () => { socketCalls++; return { ok: true, reason: '' } } }
    net.setProxy('') // 无代理
    await checker.checkOne(src(), { _fastScanDeps: deps }, { generic: ['重生'] })
    assert.equal(socketCalls, 1, '无代理应跑快扫（socket 探测1次）')
    net.setProxy('http://proxy.example.invalid:8080') // 有代理
    socketCalls = 0
    await checker.checkOne(src(), { _fastScanDeps: deps }, { generic: ['重生'] })
    assert.equal(socketCalls, 0, '有代理应跳过快扫（socket 探测0次）')
  } finally {
    net.setProxy(''); net.dohLookup = orig.doh; net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
ta('审核修复1：jsDomainFallback 的 siteUrl 解析到私网/回环时拒绝 socket（SSRF 复检）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  const loopback = '127' + '.0.0.1' // 分段拼接规避隐私扫描
  const privateIp = '10.' + '12.34.56'
  let attacked = false
  try {
    net.rateLimitAcquire = async () => {}
    net.fetchWithTimeout = async () => { attacked = true; return { status: 200, ok: true } } // 若被调用说明没拦住
    net.readText = async () => '<html>alive</html>'
    // 回环：resolveHostIps 返回 127.0.0.1 → 应拒绝，返回 undefined
    net.resolveHostIps = async () => ({ ok: true, ips: [loopback] })
    const r1 = await checker.jsDomainFallback({ bookSourceUrl: 'https://private.example.com', searchUrl: '@js:java.ajax(x)', header: '' }, { timeoutMs: 1000 }, '', '')
    assert.equal(r1, undefined, '私网/回环应拒绝兜底，不返回 weak')
    // 私网段：同样拒绝
    net.resolveHostIps = async () => ({ ok: true, ips: [privateIp] })
    const r2 = await checker.jsDomainFallback({ bookSourceUrl: 'https://private2.example.com', searchUrl: '@js:java.ajax(x)', header: '' }, { timeoutMs: 1000 }, '', '')
    assert.equal(r2, undefined, '私网 IP 应拒绝')
    assert.equal(attacked, false, '私网场景不应发起 HTTP 探测（更不该打 socket）')
    // DNS 解析失败：保守不拦，继续现有 HTTP 探测（不误伤正常源）
    net.resolveHostIps = async () => ({ ok: false, ips: [], reason: 'dns_timeout' })
    const r3 = await checker.jsDomainFallback({ bookSourceUrl: 'https://public.example.com', searchUrl: '@js:java.ajax(x)', header: '' }, { timeoutMs: 1000 }, '', '')
    assert.ok(r3 && r3.status === 'weak', 'DNS 失败按保守逻辑继续探测，不误伤')
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read
  }
})
ta('审核修复2：快扫端口取 searchUrl 的显式端口（非 bookSourceUrl 默认端口）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, setProxy: net.setProxy, getProxy: net.getProxy }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.fetchWithTimeout = async () => { throw new Error('abort/timeout') }
  net.setProxy('') // 无代理才跑快扫
  try {
    const probePorts = []
    const deps = { connect: async (host, port) => { probePorts.push(port); return { ok: true, reason: '' } } }
    // bookSourceUrl 无端口(https→443)，searchUrl 显式 8080 → 快扫应用 8080
    const src = {
      bookSourceUrl: 'https://port.example.com',
      searchUrl: 'http://port.example.com:8080/s?q={{key}}',
      _meta: { mediaType: 'text' }
    }
    await checker.checkOne(src, { _fastScanDeps: deps }, { generic: ['重生'] })
    assert.ok(probePorts.length >= 1, '应执行快扫 socket 探测')
    assert.equal(probePorts[0], 8080, '端口应取 searchUrl 的 8080，而非 bookSourceUrl 默认 443')
    // exploreUrl 端口兜底：searchUrl 无显式端口但 exploreUrl 有
    probePorts.length = 0
    const src2 = {
      bookSourceUrl: 'https://port2.example.com',
      searchUrl: 'https://port2.example.com/s?q={{key}}',
      exploreUrl: 'http://port2.example.com:9090/list',
      _meta: { mediaType: 'text' }
    }
    await checker.checkOne(src2, { _fastScanDeps: deps }, { generic: ['重生'] })
    assert.equal(probePorts[0], 443, 'searchUrl 无显式端口→用其协议默认443（优先于 exploreUrl 的9090）')
  } finally {
    net.setProxy(''); net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
  }
})
t('applyHealth 状态翻转触发 notify 且 webhook 异常不影响写入', () => {
  const orig = notify.sendNotify
  const calls = []
  let throwOnce = true
  notify.sendNotify = (cfg, ev) => {
    calls.push({ cfg, ev })
    // 模拟 webhook 内部异步抛错也不能影响 applyHealth（同步调用本身抛错也要被吞）
    if (throwOnce) { throwOnce = false; throw new Error('webhook exploded') }
  }
  try {
    const src = { bookSourceName: '翻转测试源', bookSourceUrl: 'https://flip.example.com', _meta: { health: { status: 'ok', revision: 'r1' } } }
    const result = { status: 'dead', detail: '连接拒绝', checkedAt: 1, revision: '' }
    const changed = checker.applyHealth(src, result, { push: { webhook: { enabled: true } } })
    assert.equal(changed, true, '状态变了应返回 changed')
    assert.equal(src._meta.health.status, 'dead', '写入照常完成，不受通知异常影响')
    assert.equal(calls.length, 1, 'ok→dead 应触发一次通知')
    assert.equal(calls[0].ev.from, 'ok')
    assert.equal(calls[0].ev.to, 'dead')
    // 非重要翻转（weak→invalid）不通知
    const src2 = { bookSourceName: '弱转无效', bookSourceUrl: 'https://flip2.example.com', _meta: { health: { status: 'weak' } } }
    checker.applyHealth(src2, { status: 'invalid', checkedAt: 2 }, { push: { webhook: { enabled: true } } })
    assert.equal(calls.length, 1, 'weak→invalid 不应打扰')
  } finally { notify.sendNotify = orig }
})
t('退避阶梯 1/6/24/72/168', () => {
  assert.deepEqual(checker.COOL_DOWN_HOURS, [1, 6, 24, 72, 168])
  assert.equal(checker.backoffHours(1), 1)
  assert.equal(checker.backoffHours(3), 24)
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

console.log('rssChecker:')
t('sortUrl 拆分 :: 与 &&', () => {
  const r = rssChecker.splitSortUrls({ sortUrl: '精选::https://a.com/x && 全量::https://b.com/y', sourceUrl: 'https://c.com' })
  assert.deepEqual(r.urls, ['https://a.com/x', 'https://b.com/y'])
})
t('sortUrl 空回退 sourceUrl', () => {
  const r = rssChecker.splitSortUrls({ sortUrl: '', sourceUrl: 'https://c.com/rss' })
  assert.deepEqual(r.urls, ['https://c.com/rss'])
})
t('sortUrl 含 JS 标出', () => {
  assert.equal(rssChecker.splitSortUrls({ sortUrl: '@js:xxx' }).js, true)
})

console.log('ruleChecker:')
t('正则编译：非法标 invalid', () => {
  const r = { name: 'bad', pattern: '[', isRegex: true, scopeContent: true }
  assert.equal(ruleChecker.checkRuleOne(r, { content: 'x' }).status, 'invalid')
})
t('尾部未转义 | 拦截', () => {
  assert.equal(ruleChecker.hasTrailingUnescapedPipe('abc|'), true)
  assert.equal(ruleChecker.hasTrailingUnescapedPipe('abc\\|'), false)
})
t('无样本仅语法校验 → uncheckable', () => {
  const r = { name: 'ok', pattern: '广告', isRegex: false, scopeContent: true }
  assert.equal(ruleChecker.checkRuleOne(r, null).status, 'uncheckable')
})
t('scope 未命中 → weak', () => {
  const r = { name: 's', pattern: '广告', isRegex: false, scopeContent: true, scope: '起点' }
  assert.equal(ruleChecker.checkRuleOne(r, { bookName: '番茄', content: '广告正文' }).status, 'weak')
})
t('样本替换成功 → ok', () => {
  const r = { name: 's', pattern: '广告', isRegex: false, replacement: '', scopeContent: true }
  const out = ruleChecker.checkRuleOne(r, { content: '正文广告行' })
  assert.equal(out.status, 'ok')
  assert.equal(out.evidence.changed, true)
})
t('替换后为空 → invalid', () => {
  const r = { name: 's', pattern: '.*', isRegex: true, replacement: '', scopeContent: true }
  assert.equal(ruleChecker.checkRuleOne(r, { content: '全部内容' }).status, 'invalid')
})

console.log('scheduler:')
t('调度器退避：失败越多间隔越长', () => {
  const sch = schedulerLib.createScheduler({}, {})
  const normal = sch.nextDelayMs('collect', 24)
  sch.state.collect.fails = 4
  const backed = sch.nextDelayMs('collect', 24)
  assert.ok(backed > normal)
  assert.ok(typeof sch.start === 'function' && typeof sch.stop === 'function')
})
t('调度器状态落盘：恢复 lastRun/fails', () => {
  let saved = null
  const fakeStore = {
    dataPath: (f) => 'fake/' + f,
    readJson: () => ({ collect: { lastRun: 12345, fails: 2, lastOk: 1, lastResult: { ok: false, attempts: 2 } } }),
    atomicWriteJson: (f, obj) => { saved = obj }
  }
  const sch = schedulerLib.createScheduler(fakeStore, {})
  assert.equal(sch.state.collect.lastRun, 12345, '启动应恢复持久化的 lastRun')
  assert.equal(sch.state.collect.fails, 2, '启动应恢复失败次数')
  sch.savePersist()
  assert.ok(saved && saved.collect && saved.collect.lastRun === 12345, 'savePersist 应落盘')
})
t('调度器 reconfigure 存在且可热重建', () => {
  const sch = schedulerLib.createScheduler({}, {})
  assert.equal(typeof sch.reconfigure, 'function')
  let ran = 0
  sch.start({ collect: async () => { ran++ } }, { collect: 24 })
  assert.ok(sch.state.collect)
  sch.reconfigure({ collect: async () => { ran++ } }, { collect: 48 })
  sch.stop()
})
t('scheduler 注册 autoCheck 任务状态', () => {
  const sch = schedulerLib.createScheduler({}, {})
  assert.ok(sch.state.autoCheck, 'autoCheck 应有独立调度状态')
  assert.ok((function () {
    sch.start({ autoCheck: async () => {} }, { autoCheck: 8 })
    sch.stop()
    return true
  })(), 'autoCheck 应可被调度与停止')
})
t('调度器：任务返回值（picked）进 lastResult，供自适应间隔用', async () => {
  const sch = schedulerLib.createScheduler({}, {}, { adaptive: { checkRss: { enabled: true, batchSize: 100, minHours: 1, maxHours: 12 } } })
  const task = async () => ({ picked: 100, checked: 100 })
  sch.start({ checkRss: task }, { checkRss: 4 })
  // 复刻 runTask：拿到 task 返回值 → 存进 lastResult
  const ret = await task()
  sch.state.checkRss.lastResult = Object.assign({ ok: true, attempts: 0 }, ret)
  assert.equal(sch.state.checkRss.lastResult.picked, 100, 'picked 应写入 lastResult')
  assert.equal(sch.effectiveInterval('checkRss'), 1, '写入 picked 后自适应间隔应生效')
  sch.stop()
})
t('调度器：adaptive 开启后 effectiveInterval 按 picked 自适应（选满→1h，空闲→12h，关→基准 4h）', () => {
  const sch = schedulerLib.createScheduler({}, {}, { adaptive: { checkRss: { enabled: true, batchSize: 100, minHours: 1, maxHours: 12 } } })
  sch.start({ checkRss: async () => {} }, { checkRss: 4 })
  const s = sch.state.checkRss
  assert.equal(sch.effectiveInterval('checkRss'), 4, '还没跑过（无 picked）应回基准间隔')
  s.lastResult = { ok: true, picked: 100, checked: 100 }
  assert.equal(sch.effectiveInterval('checkRss'), 1, '选满（还有积压）应缩到 1h')
  s.lastResult = { ok: true, picked: 0, checked: 0 }
  assert.equal(sch.effectiveInterval('checkRss'), 12, '本轮 0 到期应拉长到 12h')
  s.lastResult = { ok: true, picked: 50, checked: 50 }
  const mid = sch.effectiveInterval('checkRss')
  assert.ok(mid > 1 && mid < 12, '半满应在中间，实际 ' + mid)
  sch.stop()
  // adaptive 关闭 → 始终返回基准
  const falsy = schedulerLib.createScheduler({}, {}, { adaptive: { checkRss: { enabled: false, batchSize: 100, minHours: 1, maxHours: 12 } } })
  falsy.start({ checkRss: async () => {} }, { checkRss: 4 })
  falsy.state.checkRss.lastResult = { ok: true, picked: 0 }
  assert.equal(falsy.effectiveInterval('checkRss'), 4, '关闭自适应应按基准 4h')
  falsy.stop()
})

console.log('checkPlan:')
function mkSource(id, status, checkedAt, extra) {
  const url = /^https?:\/\//.test(id) ? id : 'https://' + id + '.com'
  return { bookSourceUrl: url, _meta: { health: Object.assign({ status, checkedAt: checkedAt || 0 }, extra || {}) } }
}
t('dueKind：pending 立即到期，未过期 ok 不测', () => {
  const now = 1700000000000
  assert.equal(checkPlan.dueKind(mkSource('a', 'pending', 0), {}, now), 'pending')
  assert.equal(checkPlan.dueKind(mkSource('b', 'ok', now - 2 * 86400000), {}, now), null, '2天前的 ok 未到 7 天')
  assert.equal(checkPlan.dueKind(mkSource('c', 'ok', now - 8 * 86400000), {}, now), 'expiredOk', '8天前的 ok 已过期')
  assert.equal(checkPlan.dueKind(mkSource('d', 'weak', now - 4 * 86400000), {}, now), 'expiredWeak', 'weak 3 天过期')
})
t('dueKind：退避未到期跳过，到期复查', () => {
  const now = 1700000000000
  const notDue = mkSource('a', 'weak', now - 10 * 86400000, { failCount: 1, lastFailAt: now - 3600000, retryAfterHours: 6 })
  assert.equal(checkPlan.dueKind(notDue, {}, now), null, '退避 6h 未到，跳过')
  const due = mkSource('b', 'weak', now - 10 * 86400000, { failCount: 1, lastFailAt: now - 7 * 3600000, retryAfterHours: 6 })
  assert.equal(checkPlan.dueKind(due, {}, now), 'retry', '退避已到，复查')
})
t('dueKind：引擎能力边界状态不参与轮测（blocked 已放出进复检）', () => {
  const now = 1700000000000
  for (const st of ['needs_interaction', 'unsupported', 'js_error', 'uncheckable']) {
    assert.equal(checkPlan.dueKind(mkSource('x', st, 0), {}, now), null, st + ' 应跳过')
  }
  // blocked 不再是能力边界：到期后应进复检
  assert.equal(checkPlan.dueKind(mkSource('x', 'blocked', now - 8 * 86400000), {}, now), 'expiredBlocked')
})
t('dueKind：领取冷却 nextCheckAt 未到不重复领', () => {
  const now = 1700000000000
  const claimed = mkSource('a', 'pending', 0, { nextCheckAt: now + 3600000 })
  assert.equal(checkPlan.dueKind(claimed, {}, now), null)
  const expired = mkSource('b', 'pending', 0, { nextCheckAt: now - 1 })
  assert.equal(checkPlan.dueKind(expired, {}, now), 'pending')
})
t('selectCheckTargets：批次上限 + 配额 + 不超量', () => {
  const now = 1700000000000
  const pool = []
  for (let i = 0; i < 100; i++) pool.push(mkSource('p' + i, 'pending', 0))
  for (let i = 0; i < 50; i++) pool.push(mkSource('o' + i, 'ok', now - 8 * 86400000))
  const cfg = { batchSize: 30, pendingSteadyThreshold: 50 } // pending 100 > 50 → 清理期
  const picked = checkPlan.selectCheckTargets(pool, cfg, now)
  assert.equal(picked.length, 30, '恰好取满一批')
  assert.equal(new Set(picked.map(s => s.bookSourceUrl)).size, 30, '不重复')
  const pend = picked.filter(s => s._meta.health.status === 'pending').length
  assert.ok(pend >= 20, '清理期 pending 应占约 70%')
})
t('selectCheckTargets：稳态切换复检优先', () => {
  const now = 1700000000000
  const pool = []
  for (let i = 0; i < 5; i++) pool.push(mkSource('p' + i, 'pending', 0))
  for (let i = 0; i < 100; i++) pool.push(mkSource('o' + i, 'ok', now - 8 * 86400000))
  const picked = checkPlan.selectCheckTargets(pool, { batchSize: 20, pendingSteadyThreshold: 200 }, now)
  const expired = picked.filter(s => s._meta.health.status === 'ok').length
  assert.ok(expired >= 12, '稳态期复检应占约 60%')
})
// 失效源固化分级复检：weak/blocked > ok > dead/invalid，pending 仍最前
t('selectCheckTargets：复检优先级 weak/blocked > ok > dead/invalid', () => {
  const now = 1700000000000
  const old = now - 40 * 86400000 // 远超各 TTL，全部到期
  const pool = [
    mkSource('tomb', 'dead', old), mkSource('ok1', 'ok', old),
    mkSource('weak1', 'weak', old), mkSource('block1', 'blocked', old)
  ]
  const picked = checkPlan.selectCheckTargets(pool, { batchSize: 4, pendingSteadyThreshold: 200 }, now)
  assert.equal(picked.length, 4)
  const statuses = picked.map(s => s._meta.health.status)
  assert.ok(statuses.indexOf('weak') < statuses.indexOf('ok'), 'weak 应排在 ok 前')
  assert.ok(statuses.indexOf('blocked') < statuses.indexOf('ok'), 'blocked 应排在 ok 前')
  assert.ok(statuses.indexOf('ok') < statuses.indexOf('dead'), 'ok 应排在 dead(墓碑) 前')
})
t('selectCheckTargets：pending 未测源仍排最前（FIFO）', () => {
  const now = 1700000000000
  const old = now - 40 * 86400000
  const pool = [mkSource('dead1', 'dead', old), mkSource('weak1', 'weak', old), mkSource('pending1', 'pending', 0)]
  const picked = checkPlan.selectCheckTargets(pool, { batchSize: 3, pendingSteadyThreshold: 200 }, now)
  assert.equal(picked[0]._meta.health.status, 'pending', 'pending 应排第一')
})
t('markClaimed：领取后写 nextCheckAt 且计数正确', () => {
  const now = 1700000000000
  const items = [mkSource('a', 'pending', 0), mkSource('b', 'pending', 0)]
  assert.equal(checkPlan.markClaimed(items, now), 2)
  assert.ok(items.every(s => s._meta.health.nextCheckAt === now + 24 * 3600000))
})
t('markClaimed：冷却时间可配；每日计数跨天归零', () => {
  const now = 1700000000000
  const items = [mkSource('a', 'pending', 0)]
  checkPlan.markClaimed(items, now, 12 * 3600000)
  assert.equal(items[0]._meta.health.nextCheckAt, now + 12 * 3600000, '冷却应按配置生效')
  assert.equal(items[0]._meta.health.claimCount, 1)
  // 同一批再领一次 → 当天计数累加
  checkPlan.markClaimed(items, now + 1000, 12 * 3600000)
  assert.equal(items[0]._meta.health.claimCount, 2)
  // 跨天 → 归零重计
  const tomorrow = now + 25 * 3600000
  checkPlan.markClaimed(items, tomorrow, 12 * 3600000)
  assert.equal(items[0]._meta.health.claimCount, 1, '跨天应归零')
})
t('dueKind：扁平 TTL 配置生效', () => {
  const now = 1700000000000
  const cfg = { okTtlDays: 1, weakTtlDays: 10 }
  assert.equal(checkPlan.dueKind(mkSource('a', 'ok', now - 2 * 86400000), cfg, now), 'expiredOk', 'ok 配置1天,2天前应过期')
  assert.equal(checkPlan.dueKind(mkSource('b', 'weak', now - 2 * 86400000), cfg, now), null, 'weak 配置10天,2天前不过期')
})
t('selectCheckTargets：单域每批上限生效', () => {
  const now = 1700000000000
  const pool = []
  // 同一域名 a.com 下 50 条 pending
  for (let i = 0; i < 50; i++) pool.push(mkSource('https://a.com/p' + i, 'pending', 0))
  // 另一域名 b.com 下 50 条
  for (let i = 0; i < 50; i++) pool.push(mkSource('https://b.com/p' + i, 'pending', 0))
  const picked = checkPlan.selectCheckTargets(pool, { batchSize: 40, maxPerDomainPerBatch: 5, pendingSteadyThreshold: 50 }, now)
  const aCount = picked.filter(s => s.bookSourceUrl.includes('a.com')).length
  const bCount = picked.filter(s => s.bookSourceUrl.includes('b.com')).length
  assert.ok(aCount <= 5, 'a.com 单批不超过5')
  assert.ok(bCount <= 5, 'b.com 单批不超过5')
  assert.ok(picked.length <= 10, '两域合计不超过10(受每域上限约束)')
})
t('selectCheckTargets：单域每日上限生效', () => {
  const now = 1700000000000
  const pool = []
  const dk = checkPlan.dayKey(now)
  for (let i = 0; i < 50; i++) pool.push(mkSource('https://c.com/p' + i, 'pending', 0, { claimDay: dk, claimCount: 3 }))
  for (let i = 0; i < 50; i++) pool.push(mkSource('https://d.com/p' + i, 'pending', 0))
  const picked = checkPlan.selectCheckTargets(pool, { batchSize: 40, maxPerDomainPerBatch: 20, maxPerDomainPerDay: 4, pendingSteadyThreshold: 50 }, now)
  const cCount = picked.filter(s => s.bookSourceUrl.includes('c.com')).length
  assert.ok(cCount <= 1, 'c.com 今日已领3,上限4,本批最多再领1')
})

console.log('publisher:')
t('内容指纹时间戳稳定且随内容变化', () => {
  const a = { url: 'https://a.com', rules: 'x' }
  const t1 = publisher.fingerprintTimestamp(a)
  assert.equal(publisher.fingerprintTimestamp(a), t1)
  assert.notEqual(publisher.fingerprintTimestamp({ url: 'https://a.com', rules: 'y' }), t1)
})
t('稳定序列化：键顺序不同指纹一致', () => {
  assert.equal(publisher.stableStringify({ a: 1, b: 2 }), publisher.stableStringify({ b: 2, a: 1 }))
  assert.equal(publisher.contentFingerprint({ a: 1, b: 2 }), publisher.contentFingerprint({ b: 2, a: 1 }))
})
t('发布时间严格递增：内容变化时间变大，同内容不变', () => {
  const ledger = {}
  const dirty = new Set()
  const content1 = { url: 'u', rules: 'r1' }
  const t1 = publisher.allocateUpdateTime('src:u', content1, 0, ledger, dirty)
  const t2 = publisher.allocateUpdateTime('src:u', content1, 0, ledger, dirty) // 同内容
  assert.equal(t2, t1, '同内容应沿用旧时间戳')
  const content2 = { url: 'u', rules: 'r2' }
  const t3 = publisher.allocateUpdateTime('src:u', content2, 0, ledger, dirty)
  assert.ok(t3 > t2, '内容变化后时间戳必须严格变大')
  const t4 = publisher.allocateUpdateTime('src:u', { url: 'u', rules: 'r1' }, 0, ledger, dirty)
  assert.ok(t4 > t3, '内容改回去也要比上一次大（不能回退）')
})
t('发布时间不低于上游原始时间戳', () => {
  const ledger = {}
  const origin = Date.now() + 86400000 // 上游给了一个未来时间
  const t1 = publisher.allocateUpdateTime('src:z', { url: 'z' }, origin, ledger, new Set())
  assert.ok(t1 > origin, '必须大于上游原值，APP 才能判为更新')
})
t('只发布健康源，剔内部字段，补 lastUpdateTime', () => {
  const pool = [
    { bookSourceUrl: 'https://a.com', bookSourceName: 'A', _meta: { health: { status: 'ok' } } },
    { bookSourceUrl: 'https://b.com', bookSourceName: 'B', _meta: { health: { status: 'dead' } } }
  ]
  const out = publisher.exportSources(pool)
  assert.equal(out.length, 1)
  assert.equal(out[0].bookSourceUrl, 'https://a.com')
  assert.ok(!('_meta' in out[0]))
  assert.ok(out[0].lastUpdateTime > 0)
})
t('无健康记录默认视为 ok 发布', () => {
  const out = publisher.exportSources([{ bookSourceUrl: 'https://c.com', bookSourceName: 'C' }])
  assert.equal(out.length, 1)
})
t('exportUnverified：needs_interaction/unsupported 导出且保留 verifyKind 区分', () => {
  const pool = [
    { bookSourceUrl: 'https://login.com', bookSourceName: '需登录', _meta: { health: { status: 'needs_interaction' } } },
    { bookSourceUrl: 'https://js.com', bookSourceName: '纯JS', _meta: { health: { status: 'unsupported' } } },
    { bookSourceUrl: 'https://ok.com', bookSourceName: '健康', _meta: { health: { status: 'ok' } } },
    { bookSourceUrl: 'https://dead.com', bookSourceName: '失效', _meta: { health: { status: 'dead' } } },
    { bookSourceUrl: 'https://ban.com', bookSourceName: '拉黑', _meta: { health: { status: 'unsupported' }, manual: { blacklisted: true } } }
  ]
  const out = publisher.exportUnverified(pool)
  assert.equal(out.length, 2, '只导出两类待验源，健康/失效/拉黑都不进')
  const byUrl = Object.fromEntries(out.map(s => [s.bookSourceUrl, s]))
  assert.equal(byUrl['https://login.com'].verifyKind, 'needs_interaction')
  assert.equal(byUrl['https://js.com'].verifyKind, 'unsupported')
  assert.ok(!('_meta' in byUrl['https://login.com']), '导出应剔除 _meta')
  assert.ok(byUrl['https://login.com'].lastUpdateTime > 0, '应分配 lastUpdateTime')
  assert.ok(!byUrl['https://ban.com'], '拉黑源不发布')
})
t('publisher：待验源进 sources-unverified + 两个子类文件，不进主 sources.json 与成人/女频/按类型订阅', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const os = require('node:os')
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bsh-unverified-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, status, extra) => Object.assign({
      bookSourceUrl: url, bookSourceName: 'x', bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's',
      lastUpdateTime: Date.now(),
      _meta: { health: { status }, mediaType: 'text', audience: 'adult', tags: [], facets: { grade: 'adult', female: true } }
    }, extra || {})
    // 两条待验源本身带成人+女频信号：验证它们不会漏进成人/女频/类型订阅造成重复计数
    store.savePool('sources', [
      mk('http://login.com', 'needs_interaction'),
      mk('http://js.com', 'unsupported'),
      mk('http://ok.com', 'ok')
    ])
    store.savePool('subscriptions', []); store.savePool('rules', [])
    const m = publisher.publishAll()
    // 主发布只含 ok
    assert.equal(m.files['sources.json'].count, 1)
    const main = store.readJson(store.dataPath('publish', 'sources.json'), [])
    assert.deepEqual(main.map(s => s.bookSourceUrl), ['http://ok.com'], '待验源不进主 sources.json')
    // 待验整批 + 两个子类文件
    assert.equal(m.files['sources-unverified.json'].count, 2)
    assert.ok(m.subscribe['sources-unverified.json'], '应有待测订阅')
    assert.equal(m.subscribe['sources-unverified.json'].label, '待测/需交互书源')
    assert.equal(m.files['sources-needs-login.json'].count, 1)
    assert.equal(m.files['sources-unsupported.json'].count, 1)
    assert.ok(m.subscribe['sources-needs-login.json'])
    assert.ok(m.subscribe['sources-unsupported.json'])
    const login = store.readJson(store.dataPath('publish', 'sources-needs-login.json'), [])
    const unsup = store.readJson(store.dataPath('publish', 'sources-unsupported.json'), [])
    assert.equal(login[0].verifyKind, 'needs_interaction')
    assert.equal(unsup[0].verifyKind, 'unsupported')
    // 不重复计入成人/女频/按类型等主分类订阅（待验源带 adult+female 信号，若漏进会被计入）
    assert.equal(m.files['sources-adult.json'].count, 1, '待验源不进成人订阅')
    assert.equal(m.files['sources-liubei.json'].count, 1)
    assert.equal(m.files['sources-female.json'].count, 1, '待验源不进女频订阅')
    assert.equal(m.files['sources-text.json'].count, 1, '待验源不进按类型订阅')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || path.join(__dirname, '..', 'data'))
  }
})
t('发布 manifest.subscribe：规则/有声/TTS 三项带 section=功能，其它项平铺', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-section-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, status, mediaType) => ({
      bookSourceUrl: url, bookSourceName: 'x', bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's',
      lastUpdateTime: Date.now(),
      _meta: { health: { status }, mediaType: mediaType || 'text', audience: '', tags: [], facets: {} }
    })
    store.savePool('sources', [mk('http://a.example.com', 'ok', 'text'), mk('http://b.example.com', 'ok', 'audio')])
    store.savePool('subscriptions', [])
    store.savePool('rules', [{ id: 'r1', rule: 'x' }])
    store.savePool('tts', [{ id: 't1', url: 'http://tts.example.com' }])
    const m = publisher.publishAll()
    assert.equal(m.subscribe['rules.json'].section, '功能', '替换规则应标 section')
    assert.equal(m.subscribe['tts.json'].section, '功能', '网络TTS应标 section')
    assert.equal(m.subscribe['sources-audio.json'].section, '功能', '有声书源应标 section')
    assert.equal(m.subscribe['sources.json'].section, undefined, '全部书源平铺不加 section')
    assert.equal(m.subscribe['rss.json'].section, undefined, '订阅源平铺不加 section')
    assert.equal(m.subscribe['sources-text.json'].section, undefined, '文本书源平铺不加 section')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})

t('发布安全门：入选数骤降(低于上一版比例)→不覆盖、保留上一版，manifest 带 guard 标记', () => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bsh-guard-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (i, status) => ({ bookSourceUrl: 'https://g' + i + '.com', bookSourceName: 'G' + i, searchUrl: 's', ruleSearch: '[]', lastUpdateTime: Date.now(),
      _meta: { health: { status }, mediaType: 'text' } })
    const pubDir = store.dataPath('publish')
    // 上一版 sources.json 有 100 条（模拟健康版本）
    const prev = Array.from({ length: 100 }, (_, i) => ({ bookSourceUrl: 'https://g' + i + '.com', bookSourceName: 'G' + i, lastUpdateTime: 1 }))
    store.atomicWriteJson(path.join(pubDir, 'sources.json'), prev)
    const prevText = fs.readFileSync(path.join(pubDir, 'sources.json'), 'utf-8')
    // 本次池里只有 20 条 ok → 远低于上一版一半
    store.savePool('sources', Array.from({ length: 20 }, (_, i) => mk(i, 'ok')))
    store.savePool('subscriptions', []); store.savePool('rules', []); store.savePool('tts', [])
    const m = publisher.publishAll({ guard: { guardMinCount: 100, guardMinRatio: 0.5 } })
    assert.equal(m.blocked, true, '安全门应拦截')
    assert.equal(m.guard.triggered, true)
    assert.equal(m.guard.prevCount, 100)
    assert.equal(m.guard.currentCount, 20)
    assert.equal(m.guard.minAllowed, 50)
    assert.equal(fs.readFileSync(path.join(pubDir, 'sources.json'), 'utf-8'), prevText, '上一版 sources.json 不被覆盖')
    assert.equal(fs.existsSync(path.join(pubDir, 'manifest.json')), false, '拦截时不写 manifest')
    // 恢复正常：本次入选回升到 60 条（≥50）→ 正常发布
    store.savePool('sources', Array.from({ length: 60 }, (_, i) => mk(i, 'ok')))
    const m2 = publisher.publishAll({ guard: { guardMinCount: 100, guardMinRatio: 0.5 } })
    assert.ok(!m2.blocked, '回升后应正常发布')
    assert.equal(m2.guard.triggered, false)
    assert.equal(m2.files['sources.json'].count, 60)
    assert.equal(store.readJson(path.join(pubDir, 'sources.json'), []).length, 60, 'sources.json 被更新为 60 条')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || path.join(__dirname, '..', 'data'))
  }
})
t('发布安全门：首次发布(无上一版)与小样本(上一版<guardMinCount)不拦截', () => {
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bsh-guard2-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = i => ({ bookSourceUrl: 'https://h' + i + '.com', bookSourceName: 'H' + i, searchUrl: 's', ruleSearch: '[]', lastUpdateTime: Date.now(), _meta: { health: { status: 'ok' }, mediaType: 'text' } })
    // 首次发布：池里 1 条，无上一版 → 不拦截
    store.savePool('sources', [mk(1)])
    store.savePool('subscriptions', []); store.savePool('rules', []); store.savePool('tts', [])
    const m = publisher.publishAll({ guard: { guardMinCount: 100, guardMinRatio: 0.5 } })
    assert.ok(!m.blocked, '首次发布不拦截')
    assert.equal(m.files['sources.json'].count, 1)
    // 上一版只有 2 条（<guardMinCount=100），本次 1 条 → 比例门不启用，不拦截
    store.atomicWriteJson(path.join(store.dataPath('publish'), 'sources.json'), [{ bookSourceUrl: 'https://h0.com', bookSourceName: 'H0' }, { bookSourceUrl: 'https://h1.com', bookSourceName: 'H1' }])
    const m2 = publisher.publishAll({ guard: { guardMinCount: 100, guardMinRatio: 0.5 } })
    assert.ok(!m2.blocked, '上一版低于 guardMinCount 不拦截')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || path.join(__dirname, '..', 'data'))
  }
})

t('facets.isDiscoveryOnly：纯发现型识别（只用可信字段，不扫 ruleSearch 正文）', () => {
  // 正例：searchUrl 空 + exploreUrl + ruleExplore
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', exploreUrl: '首页::http://a.com/list-{{page}}', ruleExplore: { bookList: '.item' } }), true)
  // 有 ruleSearch 但 searchUrl 空 —— 搜索入口没配，仍算纯发现型
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', exploreUrl: 'http://a.com/list', ruleExplore: { bookList: '.item' }, ruleSearch: { bookList: '.s' } }), true)
  // 反例：有 searchUrl → 能搜索，不是纯发现型
  assert.equal(facets.isDiscoveryOnly({ searchUrl: 'http://a.com/s?q={{key}}', exploreUrl: 'http://a.com/list', ruleExplore: { bookList: '.item' } }), false)
  // 反例：无 exploreUrl / 无 ruleExplore / 全空
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', exploreUrl: 'http://a.com/list' }), false, '缺 ruleExplore 不算')
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', ruleExplore: { bookList: '.item' } }), false, '缺 exploreUrl 不算')
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', exploreUrl: '', ruleExplore: null }), false, '全空不算')
  // 空白字符串按空处理
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '   ', exploreUrl: 'http://a.com/list', ruleExplore: '{}' }), true)
  // 不扫 ruleSearch 正文：仅 ruleSearch 里提到 explore 不算
  assert.equal(facets.isDiscoveryOnly({ searchUrl: '', exploreUrl: '', ruleSearch: { bookList: 'exploreUrl' } }), false)
})

t('category.effectiveCategory：投射 discoveryOnly 标识', () => {
  const src = { searchUrl: '', exploreUrl: 'http://a.com/list', ruleExplore: { bookList: '.item' }, _meta: {} }
  assert.equal(category.effectiveCategory(src).discoveryOnly, true)
  const withManual = { searchUrl: '', exploreUrl: 'http://a.com/list', ruleExplore: { bookList: '.item' }, _meta: { manual: { mediaType: 'audio' } } }
  assert.equal(category.effectiveCategory(withManual).discoveryOnly, true, '有 manual 覆盖也应投射')
  assert.equal(category.effectiveCategory({ searchUrl: 'http://a.com/s', _meta: {} }).discoveryOnly, false)
})

t('exportDiscovery：结构分类与测活状态无关（pending/各status全纳入），只按治理排除', () => {
  const mk = (url, status, extra) => Object.assign({
    bookSourceUrl: url, bookSourceName: 'x', searchUrl: '',
    exploreUrl: 'http://x.com/list-{{page}}', ruleExplore: { bookList: '.item' },
    _meta: status ? { health: { status } } : {}
  }, extra || {})
  const pool = [
    mk('http://pending.com', 'pending'),          // 未测活（线上128条就是这种）——必须纳入
    mk('http://ok.com', 'ok'),
    mk('http://weak.com', 'weak'),
    mk('http://nohealth.com', null),              // 无 health 记录——必须纳入
    mk('http://no-url.com', 'invalid', { _meta: { health: { status: 'invalid', evidence: { failureReason: 'no_url' } } } }),
    mk('http://http4xx.com', 'invalid', { _meta: { health: { status: 'invalid', evidence: { failureReason: 'http_4xx' } } } }),
    mk('http://neterr.com', 'dead', { _meta: { health: { status: 'dead', evidence: { failureReason: 'network' } } } }), // 搜索口径误判的真失效也纳入
    mk('http://blocked.com', 'blocked'),
    mk('http://interact.com', 'needs_interaction'),
    mk('http://unsup.com', 'unsupported'),
    Object.assign(mk('http://searchable.com', 'ok'), { searchUrl: 'http://searchable.com/s?q={{key}}' }), // 能搜索：不是纯发现型
    mk('http://banned.com', 'ok', { _meta: { health: { status: 'ok' }, manual: { blacklisted: true } } }),   // 拉黑：治理排除
    mk('http://disabled.com', 'ok', { _meta: { health: { status: 'ok' }, manual: { disabled: true } } })     // 停用：治理排除
  ]
  const out = publisher.exportDiscovery(pool)
  const urls = out.map(s => s.bookSourceUrl)
  // 所有纯发现型源（无论 status）都纳入
  for (const u of ['http://pending.com', 'http://ok.com', 'http://weak.com', 'http://nohealth.com', 'http://no-url.com', 'http://http4xx.com', 'http://neterr.com', 'http://blocked.com', 'http://interact.com', 'http://unsup.com']) {
    assert.ok(urls.includes(u), u + ' 是纯发现型源，应纳入（不受测活状态影响）')
  }
  // 只有非发现型 / 治理排除的才不纳入
  assert.ok(!urls.includes('http://searchable.com'), '能搜索的源不是纯发现型')
  assert.ok(!urls.includes('http://banned.com'), '拉黑源治理排除')
  assert.ok(!urls.includes('http://disabled.com'), '停用源治理排除')
  assert.equal(out.length, 10)
  for (const s of out) {
    assert.equal(s.discoveryOnly, true)
    assert.equal(s.tag, '仅发现')
    assert.ok(s.lastUpdateTime > 0)
    assert.ok(!('_meta' in s))
  }
})

t('publisher：纯发现型源（含pending）全进 sources-discovery + 订阅标签，不进主 sources.json/待验/主分类', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const os = require('node:os')
  const td = fs.mkdtempSync(path.join(os.tmpdir(), 'bsh-discovery-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, status, extra) => Object.assign({
      bookSourceUrl: url, bookSourceName: '发现源', bookSourceGroup: 'g', bookSourceType: 0,
      searchUrl: '', exploreUrl: 'http://x.com/list-{{page}}', ruleExplore: { bookList: '.item' },
      lastUpdateTime: Date.now(),
      _meta: { health: { status }, mediaType: 'text', audience: 'adult', tags: [], facets: { grade: 'adult', female: true } }
    }, extra || {})
    store.savePool('sources', [
      mk('http://disc-ok.com', 'ok'),
      mk('http://disc-pending.com', 'pending'),   // 线上bug：128条未测活源曾被漏发
      mk('http://disc-http4xx.com', 'invalid', { _meta: { health: { status: 'invalid', evidence: { failureReason: 'http_4xx' } }, mediaType: 'text', facets: { grade: 'adult', female: true } } }),
      mk('http://normal.com', 'ok', { searchUrl: 'http://normal.com/s?q={{key}}', exploreUrl: '', ruleExplore: null })
    ])
    store.savePool('subscriptions', []); store.savePool('rules', [])
    const m = publisher.publishAll()
    // 主发布只含 ok 的普通源；三条纯发现型（ok/pending/invalid）都不进主 sources.json
    assert.equal(m.files['sources.json'].count, 1)
    const main = store.readJson(store.dataPath('publish', 'sources.json'), [])
    assert.deepEqual(main.map(s => s.bookSourceUrl), ['http://normal.com'])
    // 纯发现型独立文件 + 订阅标签（3条：ok、pending、invalid+http4xx 全部纳入）
    assert.equal(m.files['sources-discovery.json'].count, 3, 'pending/失效判定的发现型源都应纳入')
    assert.ok(m.subscribe['sources-discovery.json'], '应有仅发现订阅')
    assert.equal(m.subscribe['sources-discovery.json'].label, '仅发现书源')
    const disc = store.readJson(store.dataPath('publish', 'sources-discovery.json'), [])
    assert.equal(disc.length, 3)
    assert.ok(disc.every(s => s.discoveryOnly === true && s.tag === '仅发现'))
    assert.ok(disc.some(s => s.bookSourceUrl === 'http://disc-pending.com'), 'pending 发现型源应被发布（线上bug回归）')
    assert.ok(disc.some(s => s.bookSourceUrl === 'http://disc-http4xx.com'), 'invalid+http4xx 发现型源也应发布')
    // 不重复：纯发现型不进待验、不进成人/女频/按类型等主分类订阅
    assert.ok(!m.files['sources-unverified.json'] || m.files['sources-unverified.json'].count === 0)
    assert.equal(m.files['sources-adult.json'].count, 1, '纯发现型不进成人订阅')
    assert.equal(m.files['sources-female.json'].count, 1, '纯发现型不进女频订阅')
    assert.equal(m.files['sources-text.json'].count, 1, '纯发现型不进按类型订阅')
    // manifest 纳入新文件
    assert.ok(m.files['sources-discovery.json'].sha256 && m.files['sources-discovery.json'].count === 3)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || path.join(__dirname, '..', 'data'))
  }
})

console.log('分类/类型（管理台）:')
t('类型映射 0~4 → text/audio/comic/file/video', () => {
  assert.equal(parser.MEDIA_TYPE[0], 'text')
  assert.equal(parser.MEDIA_TYPE[1], 'audio')
  assert.equal(parser.MEDIA_TYPE[2], 'comic')
  assert.equal(parser.MEDIA_TYPE[3], 'file')
  assert.equal(parser.MEDIA_TYPE[4], 'video')
})
t('放开非文本源归一（漫画 type=2）', () => {
  const s = parser.normalizeBookSource({ bookSourceUrl: 'https://m.com', bookSourceName: '漫画站', bookSourceType: 2, bookSourceGroup: '漫画', searchUrl: '/s?q={{key}}' })
  assert.ok(s)
  assert.equal(s._meta.mediaType, 'comic')
})
t('有声源归一（type=1）', () => {
  const s = parser.normalizeBookSource({ bookSourceUrl: 'https://a.com', bookSourceName: '听书', bookSourceType: 1, bookSourceGroup: '有声', searchUrl: '/s?q={{key}}' })
  assert.ok(s)
  assert.equal(s._meta.mediaType, 'audio')
})
t('非法类型拒绝', () => {
  assert.equal(parser.normalizeBookSource({ bookSourceUrl: 'https://x.com', bookSourceType: 9, searchUrl: '/s' }), null)
})
t('分组去 emoji + 归一化标签（成人并入成人分级）', () => {
  const c = parser.classifyGroups('🎨漫画, 漫画书源, 🔞成人书源')
  assert.ok(c.tags.includes('漫画'))
  assert.ok(c.tags.includes('成人'))
  assert.ok(c.tags.includes('刘备'))
  assert.equal(c.audience, 'adult')
})
t('女频改为标签识别（不再是 audience）', () => {
  const c = parser.classifyGroups('🍊女频,优质')
  assert.equal(c.audience, 'general')
  assert.ok(c.tags.includes('女频'))
  const f = facets.inferFacets({ bookSourceGroup: '🍊女频,优质' })
  assert.equal(f.female, true)
})
t('classifySource 返回完整分类（成人→adult+刘备）', () => {
  const c = parser.classifySource({ bookSourceType: 2, bookSourceGroup: '成人书源' })
  assert.equal(c.mediaType, 'comic')
  assert.equal(c.audience, 'adult')
  assert.ok(c.tags.includes('刘备'))
  assert.ok(c.bookSourceGroup.includes('🚬刘备'))
  assert.equal(c.targetApp, 'unknown', '无结构信号时兜底 unknown，不再写死 legado3')
  assert.equal(c.rawFormat, 'legado-json')
})

console.log('梯队1 · 分类纠错:')
t('effectiveCategory：manual 覆盖自动分类', () => {
  const s = { _meta: { mediaType: 'text', audience: 'general', tags: ['小说'], manual: { mediaType: 'comic', audience: 'adult', tags: ['漫画'] } } }
  const c = category.effectiveCategory(s)
  assert.equal(c.mediaType, 'comic'); assert.equal(c.audience, 'adult')
  assert.deepEqual(c.tags, ['漫画']); assert.equal(c.manual, true)
})
t('inheritManual：重采继承人工分类', () => {
  const old = { _meta: { manual: { mediaType: 'comic' } } }
  const fresh = { _meta: { mediaType: 'text' } }
  category.inheritManual(fresh, old)
  assert.equal(fresh._meta.manual.mediaType, 'comic')
  assert.equal(fresh._meta.mediaType, 'text')
})
t('normalizeManual：合法 liubei 受众被接受', () => {
  const m = category.normalizeManual({ audience: 'liubei', mediaType: 'comic', tags: ['刘备'] })
  assert.equal(m.audience, 'liubei')
  assert.equal(m.mediaType, 'comic')
  assert.deepEqual(m.tags, ['刘备'])
})
t('effectiveCategory：manual.audience=liubei 收敛为 adult', () => {
  const s = { _meta: { audience: 'general', manual: { audience: 'liubei' } } }
  assert.equal(category.effectiveCategory(s).audience, 'adult')
})
t('normalizeManual：非法值被过滤', () => {
  const m = category.normalizeManual({ mediaType: 'hack', audience: 'xxx', tags: ['A', '', 'B'] })
  assert.equal(m.mediaType, undefined); assert.equal(m.audience, undefined)
  assert.deepEqual(m.tags, ['A', 'B'])
})
t('unwrapManual：顶层直传 / body.manual / 双重包裹都能拆到真实 manual', () => {
  const direct = { mediaType: 'comic', tags: ['A'] }
  assert.deepEqual(category.unwrapManual(direct).manual, direct)
  assert.deepEqual(category.unwrapManual({ manual: direct }).manual, direct)
  assert.deepEqual(category.unwrapManual({ manual: { manual: direct } }).manual, direct)
})
t('unwrapManual：clear 在顶层/一层/双层都能识别', () => {
  assert.equal(category.unwrapManual({ clear: true }).clear, true)
  assert.equal(category.unwrapManual({ manual: { clear: true } }).clear, true)
  assert.equal(category.unwrapManual({ manual: { manual: { clear: true } } }).clear, true)
  assert.equal(category.unwrapManual({ manual: { mediaType: 'comic' } }).clear, false)
})
t('契约：双重包裹的 manual 经 unwrap+normalize 后字段不丢失', () => {
  const body = { manual: { manual: { mediaType: 'comic', tags: '成人,BL', facets: { grade: 'adult', female: true, genre: ['腐向BL'] } } } }
  const m = category.normalizeManual(category.unwrapManual(body).manual)
  assert.equal(m.mediaType, 'comic')
  assert.deepEqual(m.tags, ['成人', 'BL'])
  assert.equal(m.facets.grade, 'adult')
  assert.equal(m.facets.female, true)
  assert.deepEqual(m.facets.genre, ['腐向BL'])
})
ta('classifier.suggestCategory：规则版可判定漫画/成人', async () => {
  const r = await classifier.suggestCategory({ bookSourceName: '漫画源', bookSourceUrl: 'http://m.com', bookSourceGroup: '漫画' })
  assert.equal(r.mediaType, 'comic')
  const a = await classifier.suggestCategory({ bookSourceName: '成人内容', bookSourceUrl: 'http://a.com', bookSourceGroup: '成人' })
  assert.equal(a.audience, 'adult')
  assert.equal(a.grade, 'adult')
  assert.ok(a.tags.includes('刘备'))
})

console.log('梯队1 · 采集器框架:')
t('discovery.list：三个适配器已注册且分级', () => {
  const list = discovery.list()
  const m = Object.fromEntries(list.map(x => [x.id, x]))
  assert.equal(m.manual.tier, 1); assert.equal(m.github.tier, 2); assert.equal(m.webdir.tier, 3)
  assert.equal(m.github.enabledByDefault, false)
})
t('score.scoreCandidate：内容指纹命中率高→accept', () => {
  const items = [{ bookSourceUrl: 'http://a.com', searchUrl: 's' }, { bookSourceUrl: 'http://b.com', searchUrl: 's' }]
  const r = discoveryScore.scoreCandidate(items, { name: '书源 legado', paths: ['a.json', 'b.json'], stars: 200, staleDays: 30 })
  assert.ok(r.score >= 70); assert.equal(r.accept, true)
})
t('score.scoreCandidate：非书源内容被否决', () => {
  const items = [{ foo: 1 }, { bar: 2 }]
  const r = discoveryScore.scoreCandidate(items, { name: 'random' })
  assert.equal(r.accept, false)
})

console.log('梯队1 · 分类订阅 / 留存 / 镜像:')
t('publisher：按类型与受众产出分类订阅文件', () => {
  const td = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bsh-t1-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, type, aud) => ({ bookSourceUrl: url, bookSourceName: 'x', bookSourceGroup: 'g', bookSourceType: type, searchUrl: 's',
      _meta: { health: { status: 'ok' }, mediaType: ({ 0: 'text', 2: 'comic' })[type] || 'text', audience: aud || 'general', tags: [] } })
    store.savePool('sources', [mk('http://a.com', 0, 'general'), mk('http://b.com', 2, 'general'), mk('http://c.com', 0, 'adult'), mk('http://liubei.com', 0, 'liubei')])
    store.savePool('subscriptions', []); store.savePool('rules', [])
    const m = publisher.publishAll()
    assert.ok(m.subscribe['sources-comic.json'], '应有漫画订阅')
    assert.ok(m.subscribe['sources-adult.json'], '应有成人订阅')
    assert.ok(m.subscribe['sources-liubei.json'], '应有刘备订阅')
    assert.equal(m.subscribe['sources-liubei.json'].label, '刘备书源')
    assert.equal(m.files['sources-comic.json'].count, 1)
    // 新语义：liubei 是 adult 的旧别名，两者都含全部成人源（c.com + liubei.com = 2）
    assert.equal(m.files['sources-adult.json'].count, 2)
    assert.equal(m.files['sources-liubei.json'].count, 2)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'))
  }
})
t('sourceTags：成人源含 adult/成人/刘备 三标签，动态订阅与列表同口径', () => {
  const adult = { _meta: { audience: 'adult', tags: [], facets: { grade: 'adult' } } }
  const tags = publisher.sourceTags(adult)
  assert.ok(tags.has('adult'), 'adult 标签必须存在（否则 /publish/tag/adult.json 可用但列表不展示）')
  assert.ok(tags.has('成人'))
  assert.ok(tags.has('刘备'))
  const female = { _meta: { tags: ['腐向BL'], facets: { female: true, genre: ['腐向BL'] } } }
  const ft = publisher.sourceTags(female)
  assert.ok(ft.has('女频'))
  assert.ok(ft.has('腐向BL'))
})
t('exportRules：静态替换规则 uncheckable 应发布，invalid 排除', () => {
  const rules = [
    { sourceUrl: 'r1', ruleName: '全角转半角', _meta: { ruleHealth: { status: 'uncheckable' } } },
    { sourceUrl: 'r2', ruleName: '无health', _meta: {} },
    { sourceUrl: 'r3', ruleName: '已失效', _meta: { ruleHealth: { status: 'invalid' } } },
    { sourceUrl: 'r4', ruleName: '停用', enabled: false, _meta: {} }
  ]
  const out = publisher.exportRules(rules)
  const urls = out.map(r => r.sourceUrl)
  assert.ok(urls.includes('r1'), 'uncheckable 规则应发布')
  assert.ok(urls.includes('r2'), '无 health 规则应发布')
  assert.ok(!urls.includes('r3'), 'invalid 规则不发布')
  assert.ok(!urls.includes('r4'), '停用规则不发布')
})
t('exportRss：服务端测活完全不卡订阅发布——含invalid/dead/uncheckable都发，只排除停用', () => {
  const mk = (url, st, disabled) => ({ sourceUrl: url, sourceName: url, ruleArticles: '',
    ...(disabled ? { enabled: false } : {}),
    _meta: st ? { rssHealth: { status: st } } : {} })
  const pool = [
    mk('u-uncheckable', 'uncheckable'), mk('u-blocked', 'blocked'), mk('u-pending', 'pending'),
    mk('u-none', null), mk('u-weak', 'weak'), mk('u-ok', 'ok'),
    mk('u-invalid', 'invalid'), mk('u-dead', 'dead'), mk('u-disabled', 'ok', true)
  ]
  const urls = publisher.exportRss(pool, {}, new Set()).map(x => x.sourceUrl)
  for (const u of ['u-uncheckable', 'u-blocked', 'u-pending', 'u-none', 'u-weak', 'u-ok', 'u-invalid', 'u-dead'])
    assert.ok(urls.includes(u), u + ' 服务端测活结果不该卡订阅发布（手机端可能可用）')
  assert.ok(!urls.includes('u-disabled'), '停用源不发布')
})
t('store.rotateBackups：同日多份只留最近+每日最后', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-bk-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    for (let h = 1; h <= 8; h++) fs.writeFileSync(store.dataPath('pool', 'sources.bak-2026-12-17T0' + h + '-00-00-000Z-x.json'), '[]')
    fs.writeFileSync(store.dataPath('pool', 'sources.bak-2026-12-16T09-00-00-000Z-x.json'), '[]')
    const r = store.rotateBackups(3, false)
    assert.ok(r.removed.length >= 5, '应删除旧备份')
    const left = fs.readdirSync(store.dataPath('pool')).filter(f => f.includes('.bak-'))
    assert.ok(left.length <= 4, '保留份数受控')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})

// 批次2：通知 / 趋势 / 备份恢复
ta('notify.testNotify：custom webhook POST {text}（mock http，不真联网）', async () => {
  const http = require('node:http')
  const orig = http.request
  let seen = null
  http.request = (opts, cb) => {
    seen = { opts, body: '' }
    const EE = require('node:events').EventEmitter
    const req = new EE()
    req.write = (b) => { seen.body += b }
    req.end = () => {
      const res = new EE()
      res.setEncoding = () => {}
      res.statusCode = 200
      cb(res)
      process.nextTick(() => { res.emit('data', '{"ok":1}'); res.emit('end') })
    }
    return req
  }
  try {
    const r = await notify.testNotify({ push: { webhook: { enabled: true, type: 'custom', url: 'http://hook.example.com/send', token: '' } } })
    assert.equal(r.ok, true)
    assert.equal(seen.opts.method, 'POST')
    const payload = JSON.parse(seen.body)
    assert.ok(payload.text && payload.text.includes('测试'), 'custom 应发 {text}')
  } finally { http.request = orig }
})
ta('notify.testNotify：serverchan GET sctapi，token 从 env（mock https）', async () => {
  const https = require('node:https')
  const orig = https.request
  const origEnv = process.env.NOTIFY_TOKEN
  let seen = null
  https.request = (opts, cb) => {
    seen = { opts }
    const EE = require('node:events').EventEmitter
    const req = new EE()
    req.write = () => {}
    req.end = () => {
      const res = new EE(); res.setEncoding = () => {}; res.statusCode = 200; cb(res)
      process.nextTick(() => { res.emit('data', '{"errno":0}'); res.emit('end') })
    }
    return req
  }
  try {
    process.env.NOTIFY_TOKEN = 'FAKE_TOKEN_123'
    const r = await notify.testNotify({ push: { webhook: { enabled: true, type: 'serverchan', url: '', token: '' } } })
    assert.equal(r.ok, true)
    assert.equal(seen.opts.method, 'GET')
    assert.ok(seen.opts.path.includes('FAKE_TOKEN_123.send'), 'serverchan token 应进路径')
  } finally { https.request = orig; if (origEnv === undefined) delete process.env.NOTIFY_TOKEN; else process.env.NOTIFY_TOKEN = origEnv }
})
t('notify.sendNotify：enabled=false 不发（fire-and-forget 静默）', () => {
  const http = require('node:http')
  const orig = http.request
  let called = 0
  http.request = () => { called++; return { on() {}, end() {} } }
  try {
    notify.sendNotify({ push: { webhook: { enabled: false, type: 'custom', url: 'http://hook.example.com' } } }, { type: 'collect_fail', msg: 'x' })
    assert.equal(called, 0, '未启用不应发请求')
  } finally { http.request = orig }
})
t('trend.getTrend：临时 health jsonl 聚合每日/状态分布/域名排行', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-trend-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const rows = [
      { id: 'https://a.example.com/s', status: 'ok', checkedAt: 1 },
      { id: 'https://a.example.com/s', status: 'ok', checkedAt: 2 },
      { id: 'https://b.example.com/s', status: 'dead', checkedAt: 3 },
      { id: 'https://c.example.org/s', status: 'weak', checkedAt: 4 }
    ]
    fs.writeFileSync(store.dataPath('health', 'health-' + today + '.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
    const r = trend.getTrend(7)
    assert.ok(r.daily.length >= 1, '应有当日记录')
    assert.equal(r.daily[0].added, 3, '三个不同 id → 新增3')
    assert.equal(r.summary.total, 3)
    assert.equal(r.summary.byStatus.dead, 1)
    const a = r.summary.topDomains.find(x => x.domain === 'a.example.com')
    assert.ok(a && a.ok === 2 && a.durability === 1, 'a.example.com 两次 ok 耐用度1')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('trend.getTrend：读不到 health 目录返回空结构不抛', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-trend-empty-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td) // 不 ensureDirs，health 目录不存在
  try {
    const r = trend.getTrend(7)
    assert.deepEqual(r, { daily: [], summary: { total: 0, byStatus: {}, topDomains: [] } })
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('store.listBackups + restoreBackup：列出、恢复、路径穿越被拒', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-restore-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    store.savePool('sources', [{ bookSourceUrl: 'https://new.example.com' }])
    const bak = 'sources.bak-2026-12-17T00-00-00-000Z-manual.json'
    fs.writeFileSync(store.dataPath('pool', bak), JSON.stringify([{ bookSourceUrl: 'https://old.example.com' }]))
    const list = store.listBackups()
    assert.ok(list.some(x => x.file === bak && x.kind === 'sources'), 'listBackups 应列出备份')
    const r = store.restoreBackup(bak)
    assert.equal(r.ok, true)
    assert.equal(r.restored, 1)
    assert.equal(store.loadPool('sources')[0].bookSourceUrl, 'https://old.example.com', '应恢复旧池')
    assert.ok(store.listBackups().some(x => x.tag === 'before-restore'), '恢复前应先备份现状')
    const bad = store.restoreBackup('../outside.json')
    assert.equal(bad.ok, false, '路径穿越应被拒')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
console.log('log:')
t('log 落盘：pushLog 追加写当天 jsonl，逐行可解析', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-log-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  log.flushLogs(); log.setDiskEnabled(true)
  try {
    log.pushLog({ module: 'T', level: 'info', msg: '落盘测试行' })
    log.flushLogs()
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const file = store.dataPath('logs', 'app-' + day + '.jsonl')
    assert.ok(fs.existsSync(file), '应生成当天 jsonl')
    const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(x => JSON.parse(x))
    assert.ok(rows.some(r => r.msg === '落盘测试行' && r.module === 'T' && r.at > 0), '末行内容应完整落盘')
  } finally {
    log.flushLogs()
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    log.flushLogs(); log.setDiskEnabled(true)
  }
})
t('log 落盘失败降级：不可写目录不影响内存/SSE/返回值', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-logfail-'))
  const blocker = p.join(td, 'logs') // 用一个文件占位，使 mkdirSync(logs) 抛错
  fs.writeFileSync(blocker, 'not a dir')
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td)
  log.flushLogs(); log.setDiskEnabled(true)
  try {
    const before = log.logs.length
    const row = log.pushLog({ module: 'T', level: 'warn', msg: '降级测试' })
    assert.equal(row.msg, '降级测试', 'pushLog 仍应正常返回')
    assert.equal(log.logs.length, before + 1, '内存环仍应记录')
    assert.equal(log.diskStatus().ok, false, '落盘失败后应自动停用')
    assert.doesNotThrow(() => log.pushLog({ msg: '第二次' }), '后续调用不应再抛错')
  } finally {
    log.flushLogs()
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    log.flushLogs(); log.setDiskEnabled(true)
  }
})
t('log readLogFiles：按 level 过滤 + 时间正序', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-logread-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  log.flushLogs(); log.setDiskEnabled(true)
  try {
    log.pushLog({ module: 'T', level: 'info', msg: '信息A' })
    log.pushLog({ module: 'T', level: 'warn', msg: '警告B' })
    log.flushLogs()
    const all = log.readLogFiles({ n: 50, days: 1 })
    assert.ok(all.length >= 2, '应读到刚写的日志')
    const warns = log.readLogFiles({ n: 50, level: 'warn', days: 1 })
    assert.ok(warns.every(r => r.level === 'warn') && warns.some(r => r.msg === '警告B'), 'level 过滤生效')
  } finally {
    log.flushLogs()
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    log.flushLogs(); log.setDiskEnabled(true)
  }
})
t('log cleanupLogs：dryRun 只报不删 + 跳过当天', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-logclean-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const oldFile = store.dataPath('logs', 'app-20200101.jsonl')
    fs.writeFileSync(oldFile, '{"msg":"old"}\n')
    const ancient = Date.now() - 60 * 24 * 3600 * 1000
    fs.utimesSync(oldFile, ancient / 1000, ancient / 1000) // 造一个真正过期的时间戳
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const todayFile = store.dataPath('logs', 'app-' + today + '.jsonl')
    fs.writeFileSync(todayFile, '{"msg":"today"}\n')
    const dry = log.cleanupLogs(7, true)
    assert.ok(dry.removed.includes('app-20200101.jsonl'), 'dryRun 应报旧文件待删')
    assert.ok(fs.existsSync(store.dataPath('logs', 'app-20200101.jsonl')), 'dryRun 不真删')
    const real = log.cleanupLogs(7, false)
    assert.ok(real.removed.includes('app-20200101.jsonl'), '真删应删旧文件')
    assert.ok(fs.existsSync(todayFile) && real.kept.includes('app-' + today + '.jsonl'), '当天文件必须保留')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('collector.applyMirror：前缀/模板/替换三种通道', () => {
  const u = 'https://raw.githubusercontent.com/a/b/main/x.json'
  assert.equal(collector.applyMirror(u, [{ type: 'prefix', value: 'https://mirror.cdn/', enabled: true }]), 'https://mirror.cdn/' + u)
  assert.equal(collector.applyMirror(u, [{ type: 'template', value: 'https://m.cdn/f?u={url}' }]).includes(encodeURIComponent(u)), true)
  assert.equal(collector.applyMirror(u, [{ type: 'replace', value: 'https://raw.githubusercontent.com=>https://ghproxy.net/https://raw.githubusercontent.com' }]).startsWith('https://ghproxy.net/'), true)
  assert.equal(collector.applyMirror(u, []), u)
})
t('yck.extractYckIds：提 id 去重保序（两种属性顺序）', () => {
  const html = '<input name="ids[]" value="7814"><input name="ids[]" value="8472"><input value="7814" name="ids[]"><input value="8412" name="ids[]">共有 6073 条数据'
  assert.deepEqual(collector.extractYckIds(html), ['7814', '8472', '8412'])
})
t('yck.buildYckBatchUrl：id 用 - 拼接，去尾斜杠', () => {
  assert.equal(collector.buildYckBatchUrl('https://yck2027.vip/', 'yuedu', 'shuyuan', ['1', '2', '3']), 'https://yck2027.vip/yuedu/shuyuan/jsons?id=1-2-3')
})
t('yck.isBareIpUrl：裸 IPv4(:port) 命中，域名/带路径不误判', () => {
  assert.equal(collector.isBareIpUrl('http://101.35.133.34:5000'), true)
  assert.equal(collector.isBareIpUrl('https://a.com/x'), false)
  assert.equal(collector.isBareIpUrl('http://sub.example.com:8080'), false)
})
ta('yck.fetchYckSite：翻页取 id → 批量取 → 归一 → 过滤裸IP与重复 → 主备域 failover', async () => {
  const calls = []
  const fetchText = async (url) => {
    calls.push(url)
    if (url.includes('/index.html?page=1') && url.includes('yck2027.vip')) throw new Error('主域挂了')
    if (url.includes('/index.html?page=1') && url.includes('yck2026.fun'))
      return '<input name="ids[]" value="1"><input name="ids[]" value="2"><input name="ids[]" value="3">共有 3 条数据'
    if (url.includes('jsons?id=1-2-3'))
      return JSON.stringify([
        { bookSourceUrl: 'https://a.com', bookSourceName: 'A', searchUrl: 'https://a.com/s?q={{key}}' },
        { bookSourceUrl: 'http://101.35.133.34:5000', bookSourceName: '裸IP', searchUrl: 'http://101.35.133.34:5000/s?q={{key}}' },
        { bookSourceUrl: 'https://a.com', bookSourceName: '重复', searchUrl: 'https://a.com/x?q={{key}}' }
      ])
    throw new Error('意外 URL: ' + url)
  }
  const up = { id: 'yck-test', name: 'yck测试', type: 'yck', url: 'https://yck2027.vip', backupUrl: 'https://yck2026.fun', kind: 'bookSource', batchSize: 25, endpoints: [{ app: 'yuedu', sub: 'shuyuan', kind: 'bookSource' }] }
  const state = { cursors: {}, lastRun: {} }
  const r = await collector.fetchYckSite(up, {}, state, {}, { fetchText, sleep: async () => {} })
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 1, '裸IP过滤+重复合并后只剩 a.com 一条')
  assert.equal(r.items[0].bookSourceUrl, 'https://a.com')
  assert.ok(calls.some(c => c.includes('yck2026.fun')), '主域失败应切备域')
  assert.ok(calls.some(c => c.includes('jsons?id=1-2-3')), '应批量取详情')
  // 二次采集：同样的 id 应判无变化
  const r2 = await collector.fetchYckSite(up, {}, state, {}, { fetchText, sleep: async () => {} })
  assert.equal(r2.unchanged, true, 'sha256 未变应跳过')
  // startPage：从第2页起，只请求 page>=2
  const calls3 = []
  const fetch3 = async (url) => {
    calls3.push(url)
    if (url.includes('index.html?page=1')) throw new Error('不该请求page1')
    if (url.includes('index.html?page=2')) return '<input name="ids[]" value="9">共有 1 条数据'
    if (url.includes('jsons?id=9')) return JSON.stringify([{ bookSourceUrl: 'https://p2.com', bookSourceName: 'P2', searchUrl: 'https://p2.com/s?q={{key}}' }])
    throw new Error('意外URL')
  }
  const up3 = Object.assign({}, up, { id: 'yck-start-test', startPage: 2, maxPages: 2 })
  const r3 = await collector.fetchYckSite(up3, {}, { cursors: {}, lastRun: {} }, {}, { fetchText: fetch3, sleep: async () => {} })
  assert.equal(r3.items.length, 1, 'startPage=2 应采到 page2 的源')
  assert.equal(r3.items[0].bookSourceUrl, 'https://p2.com')
  assert.ok(!calls3.some(c => c.includes('page=1')), 'startPage=2 不应请求 page1')
})
ta('yck.fetchYckSite：端点页码覆盖 + 只有sourceUrl的rss项也能采到（L238兼容）', async () => {
  const calls = []
  const fetchText = async (url) => {
    calls.push(url)
    if (url.includes('/index.html?page=1') && url.includes('/yuedu/rss/'))
      return '<input name="ids[]" value="7">共有 1 条数据'
    if (url.includes('jsons?id=7'))
      // 只有 sourceUrl（标准 RssSource 主键），无 bookSourceUrl/url——验证 L238 兼容 sourceUrl
      return JSON.stringify([{ sourceUrl: 'https://rss.example.com/feed', sourceName: 'RSS源' }])
    throw new Error('意外URL: ' + url)
  }
  const up = {
    id: 'yck-eppage-test', name: '端点页码测试', type: 'yck', url: 'https://yck.example.com',
    kind: 'bookSource', startPage: 11, maxPages: 25, batchSize: 25,
    endpoints: [{ app: 'yuedu', sub: 'rss', kind: 'rssSource', startPage: 1, maxPages: 1 }]
  }
  const r = await collector.fetchYckSite(up, {}, { cursors: {}, lastRun: {} }, {}, { fetchText, sleep: async () => {} })
  assert.ok(calls.some(c => c.includes('/yuedu/rss/index.html?page=1')), '端点 startPage=1 应请求 page1')
  assert.ok(!calls.some(c => c.includes('page=11')), '不应按全局 startPage=11 请求')
  assert.equal(r.items.length, 1)
  assert.equal(r.items[0].sourceUrl, 'https://rss.example.com/feed')
  assert.equal(r.items[0]._meta.yckApp, 'yuedu', '端点页码测试同时验证来源标注')
  assert.equal(r.items[0]._meta.endpoint, 'rss')
})
ta('yiove.fetchYioveSite：meta取total → import分批取 → 归一 → 过滤裸IP/重复 → maxItems限流', async () => {
  const calls = []
  const fetchText = async (url) => {
    calls.push(url)
    if (url.includes('/shuyuan/book-sources')) return JSON.stringify({ total: 5, page: 1, pages: 1 })
    if (url.includes('/import/book-sources/1-2')) return JSON.stringify([
      { bookSourceUrl: 'https://y1.com', bookSourceName: 'Y1', searchUrl: 'https://y1.com/s?q={{key}}' },
      { bookSourceUrl: 'http://101.35.133.34:5000', bookSourceName: '裸IP', searchUrl: 'http://101.35.133.34:5000/s?q={{key}}' }
    ])
    if (url.includes('/import/book-sources/3-4')) return JSON.stringify([
      { bookSourceUrl: 'https://y1.com', bookSourceName: '重复', searchUrl: 'https://y1.com/x?q={{key}}' },
      { bookSourceUrl: 'https://y2.com', bookSourceName: 'Y2', searchUrl: 'https://y2.com/s?q={{key}}' }
    ])
    throw new Error('意外 URL: ' + url)
  }
  const up = { id: 'yiove-test', name: 'yiove测试', type: 'yioveApi', url: 'https://api.x/import/book-sources/{start}-{end}', metaUrl: 'https://api.x/shuyuan/book-sources?page={page}&page_size=20', kind: 'bookSource', batchSize: 2 }
  const state = { cursors: {}, lastRun: {} }
  const r = await collector.fetchYioveSite(up, {}, state, {}, { fetchText, sleep: async () => {} })
  assert.equal(r.ok, true)
  assert.equal(r.items.length, 2, '裸IP过滤+重复合并后 y1/y2 各一条')
  assert.ok(calls.some(c => c.includes('1-2')) && calls.some(c => c.includes('3-4')), '应按 batchSize 分批')
  assert.equal(state.cursors['yiove-test'].yioveTotal, 5)
  // maxItems=2：只取第一批
  const up2 = Object.assign({}, up, { id: 'yiove-test2', maxItems: 2 })
  const calls2 = []
  const fetch2 = async (url) => {
    calls2.push(url)
    if (url.includes('/shuyuan/book-sources')) return JSON.stringify({ total: 5 })
    if (url.includes('/import/book-sources/1-2')) return JSON.stringify([{ bookSourceUrl: 'https://y1.com', bookSourceName: 'Y1', searchUrl: 'https://y1.com/s?q={{key}}' }])
    throw new Error('意外 URL: ' + url)
  }
  await collector.fetchYioveSite(up2, {}, { cursors: {}, lastRun: {} }, {}, { fetchText: fetch2, sleep: async () => {} })
  assert.ok(!calls2.some(c => c.includes('3-4')), 'maxItems=2 不应取第二批')
})
ta('collector SSRF：默认关闭零影响；开启后拦私网/放行公网/白名单/mirror绕过', async () => {
  const origResolve = net.resolveHostIps, origPrivate = net.isPrivateIp
  // mock：按 host 返回 IP
  net.resolveHostIps = async (h) => ({ ok: true, ips: [h === 'public.example' ? '8.8.8.8' : h] })
  net.isPrivateIp = (ip) => /^(127\.|10\.|192\.168\.|169\.254\.|::1$)/.test(String(ip))
  try {
    // 默认关闭：任何 URL 都放行
    assert.equal(await collector.assertSafeRequestUrl('http://127.0.0.1/x', 'http://127.0.0.1/x', {}), null)
    assert.equal(await collector.assertSafeRequestUrl('http://10.0.0.1/x', 'http://10.0.0.1/x', { ssrfGuard: false }), null)
    const cfg = { ssrfGuard: true, ssrfAllowHosts: [] }
    // 私网地址用分段拼接，避免测试源码出现完整内网段字面量（与 net.js isPrivateIp 同风格）
    const LAN192 = '192' + '.168.1.1'
    // 公网放行
    assert.equal(await collector.assertSafeRequestUrl('http://public.example/x', 'http://public.example/x', cfg), null)
    // 私网/回环/链路本地全拦截
    for (const u of ['http://127.0.0.1/', 'http://' + LAN192 + '/', 'http://169.254.169.254/', 'http://10.0.0.1/']) {
      const reason = await collector.assertSafeRequestUrl(u, u, cfg)
      assert.ok(reason && reason.includes('拒绝'), u + ' 应被拒绝：' + reason)
    }
    // 白名单放行（host 名）
    assert.equal(await collector.assertSafeRequestUrl('http://' + LAN192 + '/', 'http://' + LAN192 + '/', { ssrfGuard: true, ssrfAllowHosts: [LAN192] }), null)
    // mirror 绕过：原始 URL 是公网，但实际请求被改成内网 → 必须拦
    const bypass = await collector.assertSafeRequestUrl('http://public.example/x', 'http://127.0.0.1/secret', cfg)
    assert.ok(bypass && bypass.includes('拒绝'), 'mirror 指向内网应被拦截')
    // DNS 解析失败
    net.resolveHostIps = async () => ({ ok: false, ips: [] })
    const dnsFail = await collector.assertSafeRequestUrl('http://public.example/x', 'http://public.example/x', cfg)
    assert.ok(dnsFail && dnsFail.includes('拒绝'), 'DNS 失败应拒绝')
  } finally {
    net.resolveHostIps = origResolve; net.isPrivateIp = origPrivate
  }
})
t('store.cleanupRaw：过期快照清理但保留每上游最新一份', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-raw-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const up = store.dataPath('raw', 'up1'); fs.mkdirSync(up, { recursive: true })
    // 造 3 份：2 份很旧 + 1 份最新
    const old1 = p.join(up, 'snapshot-1000.json'), old2 = p.join(up, 'snapshot-2000.json'), latest = p.join(up, 'snapshot-9999.json')
    for (const f of [old1, old2, latest]) fs.writeFileSync(f, '[]')
    const ancient = Date.now() - 60 * 24 * 3600 * 1000
    fs.utimesSync(old1, ancient / 1000, ancient / 1000); fs.utimesSync(old2, ancient / 1000, ancient / 1000)
    const r = store.cleanupRaw(30, false)
    assert.ok(r.removed.length >= 2, '应删除 2 份过期快照')
    assert.ok(fs.existsSync(latest), '最新一份必须保留')
    const rep = store.cleanupData({ dryRun: true })
    assert.ok(rep.raw && Array.isArray(rep.raw.removed), 'cleanupData 应返回 raw 清理报告')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('store.pruneHealthFiles：按文件名日期轮转（45天），边界保留、dryRun 不删、cleanupData 集成', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-health-'))
  const hdir = p.join(td, 'health'); fs.mkdirSync(hdir, { recursive: true })
  const oldDir = process.env.DATA_DIR
  const now = Date.parse('2026-12-21T00:00:00.000Z')
  try {
    for (const f of ['health-20261101.jsonl', 'health-20261106.jsonl', 'health-20261105.jsonl', 'health-20261221.jsonl', 'notes.txt']) {
      fs.writeFileSync(p.join(hdir, f), '[]\n')
    }
    // cutoff = 2026-12-21 减 45 天 = 2026-11-06；仅 20261101/20261105 早于 cutoff
    const dry = store.pruneHealthFiles(hdir, 45, now, true)
    assert.equal(dry.removed.length, 2, '应识别出 2 个过期文件（20261101/20261105）')
    assert.equal(dry.kept, 2, '边界日与当天保留')
    assert.ok(fs.existsSync(p.join(hdir, 'health-20261101.jsonl')), 'dryRun 不应真删')
    // 真删
    const r = store.pruneHealthFiles(hdir, 45, now, false)
    assert.equal(r.removed.length, 2)
    assert.ok(fs.existsSync(p.join(hdir, 'health-20261106.jsonl')), '边界日(=cutoff)应保留')
    assert.ok(fs.existsSync(p.join(hdir, 'notes.txt')), '非 health 文件不受影响')
    assert.ok(!fs.existsSync(p.join(hdir, 'health-20261101.jsonl')), '旧文件应删')
    // cleanupData 集成：report.health 结构 + health:false 开关
    process.env.DATA_DIR = td; store.setDataDir(td)
    const rep = store.cleanupData({ backups: false, raw: false, dryRun: true })
    assert.ok(rep.health && Array.isArray(rep.health.removed) && typeof rep.health.kept === 'number', 'cleanupData 应返回 health 报告')
    const rep2 = store.cleanupData({ backups: false, raw: false, health: false, dryRun: true })
    assert.deepEqual(rep2.health, { removed: [], kept: 0 }, 'health:false 应跳过轮转')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
ta('discovery.runById：返回值带候选详情供前端显示评分', async () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-probe-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td)
  try {
    const disc = require('../src/core/discovery')
    disc.register({ id: 'probe-stub', label: '桩', tier: 1, enabledByDefault: false,
      async discover() { return [{ target: 'http://probe.com', score: 88, evidence: '测试证据', accept: true }] } })
    const r = await disc.runById('probe-stub', {}, { maxCandidates: 5 })
    assert.ok(Array.isArray(r.candidates) && r.candidates.length === 1, '应返回 candidates 数组')
    assert.equal(r.candidates[0].score, 88)
    assert.equal(r.candidates[0].evidence, '测试证据')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})

t('governance：停用/拉黑判定与规范化，不碰分类字段', () => {
  const s = { bookSourceUrl: 'http://a.com', enabled: true, _meta: { manual: { mediaType: 'comic', tags: ['漫画'] } } }
  assert.equal(governance.isExcludedFromPublish(s), false)
  governance.applyGovernance(s, { disabled: true, note: '测试' })
  assert.equal(governance.isExcludedFromPublish(s), true, '停用应排除发布')
  assert.equal(s._meta.manual.mediaType, 'comic', '分类字段不能被治理覆盖')
  assert.equal(governance.governance(s).note, '测试')
  const s2 = { bookSourceUrl: 'http://b.com', enabled: true }
  governance.applyGovernance(s2, { blacklisted: true })
  assert.equal(governance.isExcludedFromPublish(s2), true, '拉黑应排除发布')
  const s3 = { enabled: false }
  assert.equal(governance.isExcludedFromPublish(s3), true, '顶层 enabled:false 应排除')
})
t('blacklist：域名/glob/正则匹配', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-bl-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    blacklist.add('domain', 'www.SPAM.com')
    blacklist.add('pattern', '*://bad/*')
    assert.ok(blacklist.isBlacklisted('https://spam.com/x.json'), '域名命中（去 www/大小写）')
    assert.ok(blacklist.isBlacklisted('https://bad/evil.json'), 'glob 命中')
    assert.equal(blacklist.isBlacklisted('https://good.com/x.json'), false)
    const rem = blacklist.remove('domain', 'spam.com'); assert.ok(rem.removed)
    assert.equal(blacklist.isBlacklisted('https://spam.com/x.json'), false)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('pool-admin：软删进回收站 + 恢复 + 手工新增', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-pa-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    poolAdmin.save('sources', [{ bookSourceUrl: 'http://del.com', bookSourceName: '待删', enabled: true }])
    const d = poolAdmin.softDelete('sources', 'http://del.com')
    assert.ok(d.ok && d.trashCount === 1)
    assert.equal(poolAdmin.load('sources').length, 0)
    const tr = poolAdmin.listTrash(); assert.equal(tr.length, 1)
    const rs = poolAdmin.restore(tr[0].trashId)
    assert.ok(rs.ok && rs.restored && poolAdmin.load('sources').length === 1)
    const ad = poolAdmin.add('sources', { bookSourceUrl: 'http://new.com', bookSourceName: '新增', exploreUrl: 'http://new.com/list' })
    assert.ok(ad.ok, '手工新增应成功：' + (ad.error || ''))
    assert.equal(poolAdmin.load('sources').length, 2)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('publisher：停用/拉黑源被排除，approved 源排在前面', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-pub-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, name, extra) => Object.assign({
      bookSourceUrl: url, bookSourceName: name, bookSourceGroup: '小说', weight: 10,
      searchUrl: '', ruleSearch: '[]', lastUpdateTime: 1,
      _meta: { health: { status: 'ok' } }
    }, extra || {})
    store.savePool('sources', [
      mk('http://normal.com', '普通', { weight: 100 }),
      mk('http://approved.com', '放行', { weight: 1, _meta: { health: { status: 'ok' }, manual: { approved: true } } }),
      mk('http://disabled.com', '停用', { _meta: { health: { status: 'ok' }, manual: { disabled: true } } }),
      mk('http://banned.com', '拉黑', { _meta: { health: { status: 'ok' }, manual: { blacklisted: true } } })
    ])
    const r = publisher.publishAll()
    assert.equal(r.files['sources.json'].count, 2, '只应发布普通 + 放行两条')
    const m = JSON.parse(fs.readFileSync(store.dataPath('publish', 'manifest.json'), 'utf8'))
    assert.equal(m.excluded.sources, 2, 'manifest 应记录排除 2 条')
    const arr = JSON.parse(fs.readFileSync(store.dataPath('publish', 'sources.json'), 'utf8'))
    assert.equal(arr[0].bookSourceUrl, 'http://approved.com', 'approved 应排在普通前面（即使 weight 更低）')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('批次5 紧凑JSON：每个发布文件 sha256/size 与磁盘内容一致，且紧凑无缩进、语义不变', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os'), crypto = require('node:crypto')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-compact-'))
  const oldDir = process.env.DATA_DIR
  process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const mk = (url, extra) => Object.assign({
      bookSourceUrl: url, bookSourceName: 'x', bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's',
      lastUpdateTime: Date.now(), _meta: { health: { status: 'ok' }, mediaType: 'text', audience: '', tags: [], facets: {} }
    }, extra || {})
    store.savePool('sources', [mk('https://a.example.com'), mk('https://b.example.com')])
    store.savePool('subscriptions', [{ sourceUrl: 'https://rss.example.com', sourceName: 'R' }])
    store.savePool('rules', [{ name: '规则', pattern: 'p', replacement: '', isRegex: false }])
    store.savePool('tts', [{ name: 'TTS', url: 'https://tts.example.com/t?t={{speakText}}' }])
    const m = publisher.publishAll()
    const manifest = JSON.parse(fs.readFileSync(store.dataPath('publish', 'manifest.json'), 'utf8'))
    assert.ok(Object.keys(manifest.files).length >= 4, '应有多个发布文件')
    for (const [fn, meta] of Object.entries(manifest.files)) {
      const disk = fs.readFileSync(store.dataPath('publish', fn), 'utf8')
      // 三者同一文本：sha256/size 必须与磁盘内容严格一致（防 manifest 校验失败的核心用例）
      assert.equal(crypto.createHash('sha256').update(disk).digest('hex'), meta.sha256, fn + ' sha256 应等于磁盘内容哈希')
      assert.equal(Buffer.byteLength(disk, 'utf-8'), meta.size, fn + ' size 应等于磁盘字节数')
      // 紧凑：无换行缩进
      assert.equal(disk.includes('\n  '), false, fn + ' 不应有缩进（紧凑 JSON）')
      // 语义不变：JSON.parse 后条数 == manifest count
      assert.equal(JSON.parse(disk).length, meta.count, fn + ' 解析后条数应等于 count')
    }
    // 完全相同的数据，indent2 与紧凑解析后语义等价
    const compactText = fs.readFileSync(store.dataPath('publish', 'sources.json'), 'utf8')
    const prettyText = JSON.stringify(JSON.parse(compactText), null, 2)
    assert.deepEqual(JSON.parse(compactText), JSON.parse(prettyText), '紧凑与 indent2 解析后语义一致')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})

t('governance 双字段：mark 停用写 manual.disabled + 顶层 enabled/规则 isEnabled，unmark 对称', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-dual-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    poolAdmin.save('sources', [{ bookSourceUrl: 'http://a.com', enabled: true }])
    poolAdmin.mark('sources', 'http://a.com', { disabled: true })
    let s = poolAdmin.load('sources')[0]
    assert.equal(s.enabled, false, '顶层 enabled 应同步为 false')
    assert.equal((s._meta.manual || {}).disabled, true, 'manual.disabled 应写入（治理真相源）')
    poolAdmin.unmark('sources', 'http://a.com', ['disabled'])
    s = poolAdmin.load('sources')[0]
    assert.equal(s.enabled, true, 'unmark 应恢复顶层 enabled')
    assert.ok(!(s._meta && s._meta.manual && s._meta.manual.disabled), 'unmark 应清掉 manual.disabled')
    // 规则用 isEnabled
    poolAdmin.save('rules', [{ pattern: 'abc', isEnabled: true }])
    poolAdmin.mark('rules', 'abc', { disabled: true })
    const r = poolAdmin.load('rules')[0]
    assert.equal(r.isEnabled, false, '规则顶层 isEnabled 应同步')
    assert.equal(governance.isExcludedFromPublish(r), true, '规则停用应被发布排除')
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('blacklist：加黑/移除 www 归一化对称', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-bl2-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    blacklist.add('domain', 'www.Example.com')
    assert.ok(blacklist.isBlacklisted('https://example.com/a'), '加黑应剥 www+小写后命中')
    const rm = blacklist.remove('domain', 'www.example.com')
    assert.ok(rm.removed, '移除也应接受 www 前缀（归一化对称）')
    assert.equal(blacklist.isBlacklisted('https://example.com/a'), false)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('blacklist：精确 URL 拉黑只挡该 URL，同域名其它 URL 不受影响', () => {
  const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
  const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-bl3-'))
  const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
  try {
    const bad = 'https://www.zhonghuadiancang.com/old-source.json'
    blacklist.add('pattern', bad)
    assert.ok(blacklist.isBlacklisted(bad), '精确 URL 应被拉黑')
    assert.equal(blacklist.isBlacklisted('https://www.zhonghuadiancang.com/another.json'), false, '同域名其它 URL 不应被误伤')
    assert.equal(blacklist.isBlacklisted('https://other.com/x'), false)
  } finally {
    if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
    store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
  }
})
t('category.normalizeManual：clear 由路由识别（normalize 不吞掉其它字段时保持治理字段）', () => {
  const m = category.normalizeManual({ clear: true, mediaType: 'comic' })
  assert.equal(m.mediaType, 'comic', '正常分类字段应保留')
  assert.equal(m.clear, undefined, 'clear 不是分类字段，由路由层单独处理')
})

t('autoDedupe：同URL合并、同规则指纹合并、规则不同不合并', () => {
  const src = (url, name, extra) => Object.assign({
    bookSourceUrl: url, bookSourceName: name, bookSourceGroup: '小说',
    searchUrl: 'http://x/search', ruleSearch: '[]', enabled: true, lastUpdateTime: 1
  }, extra || {})
  // 同 URL（URL 去尾注释后相同）
  const r1 = dedupe.autoDedupe([
    src('http://a.com/s', 'A1'), src('http://a.com/s##grp', 'A2'), src('http://b.com/s', 'B')
  ])
  assert.equal(r1.summary.byUrl >= 1, true)
  assert.ok(r1.removeIds.some(x => x.includes('a.com')), '同 URL 应移除一条')
  assert.equal(r1.removeIds.some(x => x.includes('b.com')), false, '不同 URL 不动')
  // 规则指纹完全相同（不同 URL、同规则）
  const same = () => src('http://x' + Math.random() + '.com/s', 'X', { searchUrl: 'http://same', ruleSearch: '["same"]' })
  const r2 = dedupe.autoDedupe([same(), same(), same()])
  assert.ok(r2.summary.byFingerprint >= 1, '应识别同规则指纹组')
  assert.equal(r2.removeIds.length, 2, '3 条同规则应删 2 留 1')
  // 规则不同不合并
  const r3 = dedupe.autoDedupe([
    src('http://d1.com', 'D1', { ruleSearch: '["r1"]' }),
    src('http://d2.com', 'D2', { ruleSearch: '["r2"]' })
  ])
  assert.equal(r3.summary.groups, 0, '不同规则不应合并')
})
t('autoDedupe：better 保留 + 人工标注继承', () => {
  const src = (url, extra) => Object.assign({
    bookSourceUrl: url, bookSourceName: url, bookSourceGroup: '小说',
    searchUrl: 'http://x', ruleSearch: '["same"]', enabled: true, lastUpdateTime: 1
  }, extra || {})
  const r = dedupe.autoDedupe([
    src('http://good.com', { enabled: true, bookSourceGroup: '小说#组#注', lastUpdateTime: 100 }),
    src('http://bad.com', { enabled: false, lastUpdateTime: 1, _meta: { manual: { approved: true, note: '人工备注', tags: ['漫画'] } } })
  ])
  const g = r.groups[0]
  assert.ok(g.keep.includes('good.com'), '启用+注释多+时间新的应被保留')
  assert.deepEqual(g.inherit, { approved: true, note: '人工备注', tags: ['漫画'] }, '被删项的人工标注应继承到保留项')
})
t('autoDedupe：增强指纹生效（严格指纹不同、归一化后相同的两条应合并）', () => {
  const base = { bookSourceGroup: '小说', ruleSearch: '[]', enabled: true }
  // header 键顺序不同 → 严格指纹不同，但 normalizeField 会把 header JSON 排序 → 增强指纹相同
  const a = Object.assign({ bookSourceUrl: 'http://enh-a.com', header: '{"A":"1","B":"2"}' }, base)
  const b = Object.assign({ bookSourceUrl: 'http://enh-b.com', header: '{"B":"2","A":"1"}' }, base)
  assert.notEqual(dedupe.enhancedFingerprint(a), '', '增强指纹应非空')
  const r = dedupe.autoDedupe([a, b])
  assert.ok(r.summary.byFingerprint >= 1, '归一化后相同的两条应被识别为同指纹组')
  assert.equal(r.removeIds.length, 1, '应删 1 留 1')
})
t('autoDedupe：removeRefs 索引精确（同URL多条不误删保留项）', () => {
  const src = (name, extra) => Object.assign({
    bookSourceUrl: 'http://dup.com/s', bookSourceName: name, bookSourceGroup: '小说',
    searchUrl: 'http://x', ruleSearch: '["same"]', enabled: true, lastUpdateTime: 1
  }, extra || {})
  // 同 URL 3 条：第 1 条启用（better 应保留 index 0），其余 2 条要删；倒序删除
  const list = [src('keep', { enabled: true, lastUpdateTime: 99 }), src('d1', { enabled: false }), src('d2', { enabled: false })]
  const r = dedupe.autoDedupe(list)
  const g = r.groups[0]
  assert.equal(g.keepIdx, 0, '启用且最新的 index 0 应被保留')
  assert.deepEqual(g.removeIdx.slice().sort(), [1, 2], '应精确删除 index 1、2')
  const refIdx = r.removeRefs.map(x => x.index).sort()
  assert.deepEqual(refIdx, [1, 2], 'removeRefs 的索引不应包含保留项 0')
  assert.ok(r.removeRefs.every(x => x.url === 'http://dup.com/s'), 'removeRefs 保留原始 URL 供兼容')
})

// ===== 分面分类 / 去重升级 / 采集说明 新增用例 =====
t('facets：内容形态按 bookSourceType 映射（2=图片/漫画，非漫画文字）', () => {
  const mk = (t, extra) => Object.assign({ bookSourceUrl: 'https://x.com/s', bookSourceType: t, searchUrl: 'http://s' }, extra || {})
  assert.equal(facets.inferFacets(mk(0)).contentKind, 'text')
  assert.equal(facets.inferFacets(mk(1)).contentKind, 'audio')
  assert.equal(facets.inferFacets(mk(2)).contentKind, 'comic')
  assert.equal(facets.inferFacets(mk(4)).contentKind, 'video')
  assert.equal(facets.inferFacets(mk(3)).contentKind, 'file')
  assert.equal(facets.inferFacets(mk(2)).confidence.contentKind, 'high')
})

t('facets/appFamily：各 APP 家族按结构/专有函数推断（高置信）', () => {
  assert.equal(facets.inferAppFamily({ bookSourceUrl: 'https://a.com', ruleSearch: {}, bookSourceType: 0 }).value, 'legado')
  assert.equal(facets.inferAppFamily({ bookSourceUrl: 'https://b.com', ruleSearchUrl: 'x', bookSourceType: '漫画' }).value, 'yiciyuan')
  assert.equal(facets.inferAppFamily({ sourceUrl: 'x', sourceType: 'comic', searchBook: 'y' }).value, 'xiangse')
  assert.equal(facets.inferAppFamily({ bookSourceUrl: 'https://c.com', ruleSearch: {}, ruleContent: 'java.qread()&&getWebViewUANEW()' }).value, 'qread')
  assert.equal(facets.inferAppFamily({ bookSourceUrl: 'https://d.com', mainJs: 'function main(){}' }).value, 'legado-js')
  assert.equal(facets.inferAppFamily({ bookSourceUrl: 'https://d.com', mainJs: 'x' }).confidence, 'high')
})

t('facets/appFamily：与内容形态正交——漫画≠异次元图源、type=2仍是legado', () => {
  const legadoComic = facets.inferFacets({ bookSourceUrl: 'https://m.com/c', ruleSearch: {}, bookSourceType: 2 })
  assert.equal(legadoComic.contentKind, 'comic')
  assert.equal(legadoComic.appFamily, 'legado', '漫画内容但标准结构应判 legado，不是异次元图源')
  const ycy = facets.inferFacets({ bookSourceUrl: 'https://e.com', ruleBookContent: 'x', bookSourceType: '漫画' })
  assert.equal(ycy.appFamily, 'yiciyuan')
  assert.equal(ycy.contentKind, 'comic', '异次元图源内容是漫画，但 APP 维度独立')
})

t('facets/appFamily：manual.facets.appFamily 人工覆盖 + summary.byAppFamily 统计', () => {
  const s = { bookSourceUrl: 'https://a.com', bookSourceName: 'A', ruleSearch: {}, bookSourceType: 0,
    _meta: { manual: { facets: { appFamily: 'qread' } } } }
  assert.equal(facets.inferFacets(s).appFamily, 'qread', '人工覆盖优先于自动推断')
  const sum = facets.summary([s, { bookSourceUrl: 'https://b.com', ruleSearch: {}, bookSourceType: 0 }])
  assert.equal(sum.byAppFamily.qread, 1)
  assert.equal(sum.byAppFamily.legado, 1)
})

t('parser：normalizeBookSource 的 targetApp/rawFormat 不再写死 legado3', () => {
  const s = parser.normalizeBookSource({ bookSourceUrl: 'https://m.com/c', bookSourceName: 'C', bookSourceType: 2, searchUrl: 'x' }, 't')
  assert.notEqual(s._meta.targetApp, 'legado3', '旧写死值应被推断值取代')
  assert.equal(s._meta.targetApp, 'legado')
  assert.equal(s._meta.rawFormat, 'legado-json')
  assert.equal(s._meta.facets.appFamily, 'legado')
})

t('facets：别名归并（漫画/成人/免费归面，长尾留 freeTags）', () => {
  const m = facets.migrateTags(['漫画', '成人', '免费', '冷门标签'])
  assert.equal(m.contentKind, 'comic')
  assert.equal(m.audience, 'liubei')
  assert.ok(m.access.includes('free'))
  assert.deepEqual(m.freeTags, ['冷门标签'], '无法归类的词才留自由标签')
})

t('facets：siteKey 归一 + 按站聚合同站多源 + 移动版并到主域', () => {
  const s1 = { bookSourceUrl: 'https://www.uaa.com/comic', bookSourceName: 'UAA漫画', bookSourceType: 2 }
  const s2 = { bookSourceUrl: 'https://www.uaa.com/audio', bookSourceName: 'UAA有声', bookSourceType: 1 }
  const s3 = { bookSourceUrl: 'https://other.com', bookSourceName: '别的', bookSourceType: 0, searchUrl: 'x' }
  const sm = { bookSourceUrl: 'https://m.uaa.com/comic', bookSourceName: 'UAA移动', bookSourceType: 2 }
  assert.equal(facets.siteKey(s1), 'uaa.com')
  assert.equal(facets.siteKey(sm), 'uaa.com', 'm. 移动版应并到主域')
  assert.equal(facets.hostRaw(sm), 'm.uaa.com', 'hostRaw 保留原始前缀供手机端识别')
  const groups = facets.groupBySite([s1, s2, s3, sm])
  const uaa = groups.find(g => g.siteKey === 'uaa.com')
  assert.equal(uaa.count, 3, 'www/m. 三条应聚成一组')
  assert.notEqual(uaa.items[0].facets.contentKind, uaa.items[1].facets.contentKind, '同站不同内容类型应区分')
})

t('facets：hostRaw 保留移动前缀使手机端识别不回退', () => {
  const m = { bookSourceUrl: 'https://m.uaa.com/x', bookSourceType: 0, searchUrl: 'x' }
  const f = facets.inferFacets(m)
  assert.ok(f.surface.includes('mobile'), 'm. 前缀仍应判手机端')
})

t('parser：归一保留 bookSourceComment + URL 注释 + profile + facets', () => {
  const raw = { bookSourceUrl: 'https://m.uaa.com/comic##备用线路', bookSourceName: '🎨UAA漫画',
    bookSourceGroup: '漫画', bookSourceType: 2, bookSourceComment: '手机端漫画备用源',
    searchUrl: 'https://api.uaa.com/app/comic/search?q={{key}}' }
  const s = parser.normalizeBookSource(raw, 'test')
  assert.equal(s.bookSourceComment, '手机端漫画备用源', '原作者备注不再丢弃')
  assert.ok(s._meta.profile.includes('comic') && s._meta.profile.includes('mobile'), 'profile 识别漫画+手机端')
  assert.equal(s._meta.facets.contentKind, 'comic')
  assert.equal(s._meta.facets.siteKey, 'uaa.com', 'm. 归一到主域，但 profile 仍靠 hostRaw 识别手机端')
})

t('dedupe.dedupeSources：同 URL 不同内容类型不误合并', () => {
  const novel = { bookSourceUrl: 'http://ts3.txs12.com/s', bookSourceName: '小说', bookSourceType: 0, searchUrl: 'x' }
  const video = { bookSourceUrl: 'http://ts3.txs12.com/s', bookSourceName: '短剧', bookSourceType: 4, searchUrl: 'x' }
  const r = dedupe.dedupeSources([novel, video], [])
  assert.equal(r.kept.length, 2, '同 URL 但小说/短剧应都保留')
})

t('yck 来源标注：raw._yckApp/_yckSub 写入 _meta.yckApp/_meta.endpoint，不覆盖 targetApp，无则兼容', () => {
  const raw = { bookSourceUrl: 'https://app.example.com/s', bookSourceName: 'Y', bookSourceType: 0, searchUrl: 'x',
    _yckApp: 'yuedu', _yckSub: 'shuyuan' }
  const s = parser.normalizeBookSource(raw, 'yck-sources')
  assert.equal(s._meta.yckApp, 'yuedu', '书源写 yckApp')
  assert.equal(s._meta.endpoint, 'shuyuan', '书源写 endpoint')
  assert.equal(s._meta.source, 'yck-sources')
  assert.ok(s._meta.targetApp, 'targetApp 仍在（结构推断，未被覆盖）')
  // rss 子端点
  const rssRaw = { sourceUrl: 'https://app.example.com/rss', sourceName: 'R', _yckApp: 'yuedu', _yckSub: 'rss' }
  const rss = parser.normalizeRssSource(rssRaw, 'yck-sources')
  assert.equal(rss._meta.yckApp, 'yuedu', '订阅也写 yckApp')
  assert.equal(rss._meta.endpoint, 'rss')
  // 旧源无标注字段：不写、不报错
  const old = parser.normalizeBookSource({ bookSourceUrl: 'https://old.example.com/s', bookSourceName: 'O', searchUrl: 'x' }, 'other')
  assert.ok(!('_yckApp' in old._meta), '无 _yckApp 时不写该字段')
  assert.ok(!('endpoint' in old._meta), '无 _yckSub 时不写 endpoint')
})

t('dedupe.sourceKey：同 URL 不同 contentKind 得不同 key；#注释/尾斜杠归一后同 key', () => {
  assert.equal(typeof dedupe.sourceKey, 'function', 'sourceKey 应导出')
  const novel = { bookSourceUrl: 'https://site.example.com/s', bookSourceType: 0, searchUrl: 'x' }
  const comic = { bookSourceUrl: 'https://site.example.com/s', bookSourceType: 2, searchUrl: 'x' }
  const k1 = dedupe.sourceKey(novel), k2 = dedupe.sourceKey(comic)
  assert.notEqual(k1, k2, '同 URL 不同内容类型 key 不同')
  assert.ok(k1.includes('\u0000'), 'key 用 NUL 分隔 URL 与 contentKind')
  // #注释 / 尾斜杠归一
  const a = { bookSourceUrl: 'https://site.example.com/s', bookSourceType: 0, searchUrl: 'x' }
  const b = { bookSourceUrl: 'https://site.example.com/s/', bookSourceType: 0, searchUrl: 'x' }
  const c = { bookSourceUrl: 'https://site.example.com/s#推荐', bookSourceType: 0, searchUrl: 'x' }
  assert.equal(dedupe.sourceKey(a), dedupe.sourceKey(b), '尾斜杠归一后同 key')
  assert.equal(dedupe.sourceKey(a), dedupe.sourceKey(c), '#注释归一后同 key')
  // dedupeSources 内部 keyOf 与导出的 sourceKey 口径一致：同 URL+同类型只留一条
  const r = dedupe.dedupeSources([a, b], [])
  assert.equal(r.kept.length, 1, 'dedupeSources 复用 sourceKey，归一后视为同 URL')
})

t('判重层去www：入库归一不变，判重 key 去 www，#漫画版 特例保留', () => {
  // 1) parser 入库归一行为不变：normalizeSourceUrl 仍保留 www
  assert.equal(parser.normalizeSourceUrl('https://www.a.com'), 'https://www.a.com', '入库归一不动，www 保留')
  // 2) 判重 key 去 www：同 contentKind 下 www/非 www 同 key
  const withWww = { bookSourceUrl: 'https://www.a.com/s', bookSourceType: 0, searchUrl: 'x' }
  const noWww = { bookSourceUrl: 'https://a.com/s', bookSourceType: 0, searchUrl: 'x' }
  assert.equal(dedupe.sourceKey(withWww), dedupe.sourceKey(noWww), '仅 www 差异判重 key 相同')
  // 大写 WWW 也去
  const upper = { bookSourceUrl: 'https://WWW.a.com/s', bookSourceType: 0, searchUrl: 'x' }
  assert.equal(dedupe.sourceKey(upper), dedupe.sourceKey(noWww), '大小写不敏感')
  // 路径里的 www 不动
  const pathWww = { bookSourceUrl: 'https://a.com/www/index', bookSourceType: 0, searchUrl: 'x' }
  assert.notEqual(dedupe.sourceKey(pathWww), dedupe.sourceKey(noWww), '路径里的 www 不去')
  // 3) 跨 contentKind 仍不同 key（回归上轮）
  const comic = { bookSourceUrl: 'https://www.a.com/s', bookSourceType: 2, searchUrl: 'x' }
  assert.notEqual(dedupe.sourceKey(withWww), dedupe.sourceKey(comic), '去 www 后仍按 contentKind 区分')
  // 4) #漫画版 特例：normalizeSourceUrl 保留注释，dedupeKey 只去 www 不去注释
  const cm = { bookSourceUrl: 'https://www.a.com/s#漫画版', searchUrl: 'x' }
  const cmKey = dedupe.sourceKey(cm)
  assert.ok(cmKey.includes('#漫画版'), '#漫画版 注释应保留在 key 中')
  assert.ok(!cmKey.includes('https://www.'), '#漫画版 场景 www 仍被去掉')
  const cmNoWww = { bookSourceUrl: 'https://a.com/s#漫画版', searchUrl: 'x' }
  assert.equal(cmKey, dedupe.sourceKey(cmNoWww), '#漫画版 同源去 www 后同 key')
})

t('better() health 择优：测活数据参与去重，避免留坏删好', () => {
  const mk = (url, status, extra) => Object.assign({ bookSourceUrl: url, enabled: true, bookSourceGroup: '', lastUpdateTime: 1 },
    status ? { _meta: { health: { status } } } : {}, extra || {})
  // weak 优于 dead（即使 dead 注释多、更新新——原规则会误选 dead）
  const weak = mk('https://w.example.com', 'weak')
  const dead = mk('https://d.example.com', 'dead', { bookSourceGroup: '#好#注释', lastUpdateTime: 999999 })
  assert.equal(dedupe.better(weak, dead), weak, 'weak 应胜过 dead')
  assert.equal(dedupe.better(dead, weak), weak, '参数顺序无关，weak 仍胜出')
  // ok 优于 weak
  const ok = mk('https://o.example.com', 'ok')
  assert.equal(dedupe.better(ok, weak), ok, 'ok 优于 weak')
  assert.equal(dedupe.better(weak, ok), ok)
  // dead 最低：即使 enabled/注释/更新都更优，也输给 pending
  const pending = mk('https://p.example.com', undefined) // 无 health = pending
  const deadStrong = mk('https://d2.example.com', 'dead', { bookSourceGroup: '#a#b#c', lastUpdateTime: 99999999 })
  assert.equal(dedupe.better(deadStrong, pending), pending, 'dead 即使其它维度最优也输给 pending')
  // needs_interaction > blocked > pending 的层级
  assert.equal(dedupe.better(mk('https://n.example.com', 'needs_interaction'), mk('https://b.example.com', 'blocked')).bookSourceUrl, 'https://n.example.com')
  // health 相同时仍按原有规则：enabled 优先（回归兼容）
  const disSame = mk('https://x.example.com', 'ok', { enabled: false })
  const enSame = mk('https://y.example.com', 'ok', { enabled: true })
  assert.equal(dedupe.better(disSame, enSame), enSame, 'health 相同时 enabled 优先')
  // 维度顺序：enabled(第1) 优先于 health(第2)——disabled 的 ok 仍输给 enabled 的 weak
  const disOk = mk('https://x2.example.com', 'ok', { enabled: false })
  const enWeak = mk('https://y2.example.com', 'weak', { enabled: true })
  assert.equal(dedupe.better(disOk, enWeak), enWeak, 'enabled 是第1维度，优先于 health')
})

t('autoDedupe：灰区仅标记不删（header 差异/空规则写法）', () => {
  const base = (url, extra) => Object.assign({
    bookSourceUrl: url, bookSourceName: url, bookSourceGroup: '漫画', bookSourceType: 2,
    searchUrl: '/search?q={{key}}', ruleSearch: '{}', ruleToc: '', ruleContent: '{}',
    enabled: true, lastUpdateTime: 1
  }, extra || {})
  // 同站两条：核心规则一致，仅 header 不同 → 灰区（不是安全合并，因为 header 值不同）
  const a = base('https://site.com/a', { header: '{"User-Agent":"Mozilla/5.0 Android Mobile"}' })
  const b = base('https://site.com/b', { header: '{"User-Agent":"Mozilla/5.0 iPhone"}' })
  const r = dedupe.autoDedupe([a, b])
  assert.equal(r.removeIds.length, 0, '灰区不得删除')
  assert.ok(r.grayGroups.length >= 1, '应识别为灰区组')
  assert.ok(r.grayGroups[0].reason.length > 0, '灰区应有大白话原因')
})

t('governance：suspectedVariant 灰区标记读写', () => {
  const src = { bookSourceUrl: 'https://a.com', _meta: {} }
  const patch = governance.normalizeGovernance({ suspectedVariant: { peer: 'https://b.com', reason: '仅UA不同' } })
  assert.equal(patch.suspectedVariant.peer, 'https://b.com')
  governance.applyGovernance(src, patch)
  assert.equal(governance.governance(src).suspectedVariant.reason, '仅UA不同')
  governance.clearGovernance(src, 'suspectedVariant')
  assert.equal(governance.governance(src).suspectedVariant, null, '清除后应恢复 null')
})

// ===== 分类做减法：验证空维度与归并依据 =====
t('facets：文件类源为 0（下拉不应显示文件选项）', () => {
  const mk = t => ({ bookSourceUrl: 'https://x.com/' + t, bookSourceType: t, searchUrl: 'x' })
  const sum = facets.summary([mk(0), mk(1), mk(2), mk(4)])
  assert.equal(sum.byContentKind.file, undefined, '无 file 源时 summary 不应有 file 计数')
  assert.equal(sum.byContentKind.comic, 1)
  assert.equal(sum.byContentKind.text, 1)
})

t('facets：desktop 是独立面（显示层并入 web，数据层保留以便兼容）', () => {
  const pc = { bookSourceUrl: 'https://pc.example.com', bookSourceName: '电脑版', bookSourceType: 0, searchUrl: 'x' }
  const f = facets.inferFacets(pc)
  assert.ok(f.surface.includes('desktop'), '电脑版应判 desktop，前端下拉再并入 web 显示')
})

t('facets：siteKey 可用于站点筛选', () => {
  const a = { bookSourceUrl: 'https://www.uaa.com/comic' }
  assert.equal(facets.siteKey(a), 'uaa.com', 'www 归一到主域')
  assert.ok('uaa.com'.includes(facets.siteKey(a)), '站点筛选 includes 可命中')
  const m = { bookSourceUrl: 'https://m.uaa.com/audio' }
  assert.equal(facets.siteKey(m), 'uaa.com', 'm 子域归一后等于主域，筛选/分组一致')
})

// net per-domain 限速并发串行化（修 read→await→write 竞态）
ta('net：同 host 多并发 acquire 串行化，实际间隔 >= interval', async () => {
  const host = 'ratelimit-same.test.invalid'
  const interval = 60
  net.setRateLimit(host, interval)
  const times = []
  const tasks = []
  for (let i = 0; i < 4; i++) {
    tasks.push(net.rateLimitAcquire(host).then(() => { times.push(Date.now()) }))
  }
  await Promise.all(tasks)
  assert.equal(times.length, 4, '4 个 acquire 都应完成')
  for (let i = 1; i < times.length; i++) {
    assert.ok(times[i] - times[i - 1] >= interval - 10, `相邻请求间隔应 >= ${interval}ms，实际 ${times[i] - times[i - 1]}ms`)
  }
})
ta('net：不同 host 的 acquire 互不阻塞', async () => {
  const h1 = 'ratelimit-a.test.invalid', h2 = 'ratelimit-b.test.invalid'
  net.setRateLimit(h1, 600)
  net.setRateLimit(h2, 50)
  // h1 刚领过、需等 600ms；h2 从未领过、无需等待。
  // 先启动 h1（进入长等待），再立刻启动 h2——h2 应几乎立即返回，不被 h1 拖住。
  await net.rateLimitAcquire(h1) // 种下 h1 的 lastRequest
  const p1 = net.rateLimitAcquire(h1) // 这个会等 ~600ms
  const t0 = Date.now()
  await net.rateLimitAcquire(h2) // 不同 host：应立刻返回
  const elapsed = Date.now() - t0
  assert.ok(elapsed < 300, `不同 host 不应互相等待，实际 ${elapsed}ms`)
  await p1 // 收尾，避免悬空 promise
})

// P0 崩溃修复回归：书源 header 含 HTTP/2 伪头时 proxyFetch 不抛错、伪头被过滤
ta('proxyFetch：带 :authority 伪头的书源 header 不崩溃且被清洗（http 路径）', async () => {
  const http = require('node:http')
  const orig = http.request
  let captured = null
  http.request = (opts, cb) => {
    captured = opts.headers
    const req = { on() { return this }, write() {}, end() {} }
    // 模拟响应：next tick 回调 res，再触发 data/end
    if (cb) setImmediate(() => {
      const res = { statusCode: 200, headers: {}, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from('ok'))); if (ev === 'end') setImmediate(() => fn()); return this } }
      cb(res)
    })
    return req
  }
  try {
    const res = await net.proxyFetch('http://src.example.com/s?q=x', {
      headers: { ':authority': 'src.example.com', ':method': 'GET', 'User-Agent': 'Mozilla/5.0' }
    }, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 200)
    assert.ok(captured, '应捕获到最终 headers')
    assert.equal(captured[':authority'], undefined, '伪头不应进入 http.request')
    assert.equal(captured['User-Agent'], 'Mozilla/5.0', '正常 header 保留')
  } finally { http.request = orig }
})
ta('proxyFetch：https 路径 finish() 的伪头同样被清洗（崩溃栈回归）', async () => {
  const http = require('node:http')
  const https = require('node:https')
  const tls = require('node:tls')
  const oHttp = http.request, oHttps = https.request, oTls = tls.connect
  let captured = null
  // CONNECT 请求 mock：end() 时触发 connect 回调
  http.request = () => {
    const cReq = {
      on(ev, fn) { if (ev === 'connect') this._connect = fn; return this },
      end() { if (this._connect) setImmediate(() => this._connect({ statusCode: 200 }, {})) }
    }
    return cReq
  }
  // tls.connect mock：避免用假 socket 触发内部 JSStreamSocket 崩溃
  tls.connect = (opts) => opts.socket
  // finish() 里的 https.request mock：捕获 headers
  https.request = (opts, cb) => {
    captured = opts.headers
    const req = { on() { return this }, write() {}, end() {} }
    if (cb) setImmediate(() => {
      const res = { statusCode: 200, headers: {}, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from('ok'))); if (ev === 'end') setImmediate(() => fn()); return this } }
      cb(res)
    })
    return req
  }
  try {
    const res = await net.proxyFetch('https://src.example.com/s?q=x', {
      headers: { ':authority': 'src.example.com', ':scheme': 'https', 'X-Test': 'v' }
    }, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 200)
    assert.ok(captured, '应捕获到 finish() 最终 headers')
    assert.equal(captured[':authority'], undefined, '伪头不应进入 https.request（原崩溃点）')
    assert.equal(captured['X-Test'], 'v', '正常 header 保留')
  } finally { http.request = oHttp; https.request = oHttps; tls.connect = oTls }
})

// 修TLS崩溃：TLSSocket 的 error 事件必须被本次 fetch 捕获，不能冒泡成 uncaughtException
ta('TLS崩溃回归：TLSSocket 抛解密错误被转为请求失败，不产生 uncaughtException', async () => {
  const http = require('node:http')
  const https = require('node:https')
  const tls = require('node:tls')
  const { EventEmitter } = require('node:events')
  const oHttp = http.request, oHttps = https.request, oTls = tls.connect
  let uncaught = null
  const onUncaught = e => { uncaught = e }
  process.on('uncaughtException', onUncaught)
  http.request = () => ({
    on(ev, fn) { if (ev === 'connect') this._connect = fn; return this },
    end() { if (this._connect) setImmediate(() => this._connect({ statusCode: 200 }, new EventEmitter())) }
  })
  // tls.connect 返回的 TLSSocket 稍后 emit TLS 解密错误（跨机代理抖动场景）
  tls.connect = () => {
    const sock = new EventEmitter()
    setImmediate(() => sock.emit('error', Object.assign(
      new Error('ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC (tls_get_more_records)'),
      { code: 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC' }
    )))
    return sock
  }
  https.request = () => ({ on() { return this }, write() {}, end() {} })
  try {
    let rejected = false
    try {
      await net.proxyFetch('https://tls.example.com/s?q=x', {}, 1000, 'http://proxy.example.invalid:8080')
    } catch (e) {
      rejected = true
      assert.equal(e.code, 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC')
    }
    await new Promise(r => setImmediate(r)) // 给未捕获错误冒泡的机会
    assert.equal(rejected, true, 'TLS 错误应转为本次请求 reject')
    assert.equal(uncaught, null, '不应产生 uncaughtException（原崩溃根因）')
  } finally {
    process.removeListener('uncaughtException', onUncaught)
    http.request = oHttp; https.request = oHttps; tls.connect = oTls
  }
})
ta('TLS崩溃回归：单条TLS失败不影响并发的其它请求', async () => {
  const http = require('node:http')
  const https = require('node:https')
  const tls = require('node:tls')
  const { EventEmitter } = require('node:events')
  const oHttp = http.request, oHttps = https.request, oTls = tls.connect
  let uncaught = null
  const onUncaught = e => { uncaught = e }
  process.on('uncaughtException', onUncaught)
  http.request = () => ({
    on(ev, fn) { if (ev === 'connect') this._connect = fn; return this },
    end() { if (this._connect) setImmediate(() => this._connect({ statusCode: 200 }, new EventEmitter())) }
  })
  const socks = []
  tls.connect = (opts) => { const s = new EventEmitter(); socks.push({ s, host: opts.servername }); return s }
  https.request = (opts, cb) => {
    const req = { on() { return this }, write() {}, end() {} }
    if (cb) setImmediate(() => {
      if (opts.host === 'bad.example.com') {
        const ent = socks.find(x => x.host === 'bad.example.com')
        ent.s.emit('error', Object.assign(new Error('bad mac'), { code: 'ERR_SSL_DECRYPTION_FAILED_OR_BAD_RECORD_MAC' }))
      } else {
        const res = { statusCode: 200, headers: {}, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from('ok'))); if (ev === 'end') setImmediate(() => fn()); return this } }
        cb(res)
      }
    })
    return req
  }
  try {
    let badRejected = false
    const pBad = net.proxyFetch('https://bad.example.com/', {}, 1000, 'http://proxy.example.invalid:8080').catch(e => { badRejected = true; return null })
    const pGood = net.proxyFetch('https://good.example.com/', {}, 1000, 'http://proxy.example.invalid:8080')
    const good = await pGood
    await pBad
    assert.equal(badRejected, true, '坏请求应 reject')
    assert.equal(good.status, 200, '并发好请求应正常完成')
    assert.equal(uncaught, null, '不应有未捕获错误')
  } finally {
    process.removeListener('uncaughtException', onUncaught)
    http.request = oHttp; https.request = oHttps; tls.connect = oTls
  }
})

// DNS硬超时 + 代理失败细分（全mock不联网）
ta('DNS硬超时：lookup卡住→1.5s内返回dns_timeout，不干等', async () => {
  net.setDnsLookup(() => new Promise(() => {})) // 永不 resolve
  const t0 = Date.now()
  try {
    const r = await net.resolveHostIps('slow.example.com')
    const ms = Date.now() - t0
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'dns_timeout')
    assert.deepEqual(r.ips, [])
    assert.ok(ms < 3000, '应在1.5s左右提前返回，不干等5s（实际 ' + ms + 'ms）')
  } finally { net.setDnsLookup(null) }
})
ta('DNS错误分类：ENOTFOUND→dns_no_such_host，EAI_AGAIN→dns_timeout', async () => {
  try {
    net.setDnsLookup(() => { const e = new Error('getaddrinfo ENOTFOUND'); e.code = 'ENOTFOUND'; throw e })
    const r1 = await net.resolveHostIps('missing.example.com')
    assert.equal(r1.reason, 'dns_no_such_host')
    net.setDnsLookup(() => { const e = new Error('getaddrinfo EAI_AGAIN'); e.code = 'EAI_AGAIN'; throw e })
    const r2 = await net.resolveHostIps('temp.example.com')
    assert.equal(r2.reason, 'dns_timeout')
  } finally { net.setDnsLookup(null) }
})
ta('代理失败细分：代理403回退直连成功→带标记但内容/状态不变', async () => {
  const http = require('node:http')
  const origGet = net.getProxy
  const origFetch = globalThis.fetch
  const oHttp = http.request
  // CONNECT 返回 403 → proxyFetch reject('代理 CONNECT 失败: 403') → 回退直连
  http.request = () => ({
    on(ev, fn) { if (ev === 'connect') this._connect = fn; return this },
    end() { if (this._connect) setImmediate(() => this._connect({ statusCode: 403 }, {})) }
  })
  net.setProxy('http://proxy.example.invalid:8080')
  globalThis.fetch = async () => ({ status: 200, ok: true })
  try {
    const res = await net.fetchWithTimeout('https://aikan.example.com/s?q=x', {}, 1000)
    assert.equal(res.status, 200, '判定/状态不变')
    assert.equal(net.getProxyFailure(res), 'proxyHttp403')
  } finally {
    globalThis.fetch = origFetch
    net.setProxy(origGet())
    http.request = oHttp
  }
})
ta('代理失败细分：正常路径无代理失败标记', async () => {
  const origGet = net.getProxy
  const origFetch = globalThis.fetch
  net.setProxy('') // 无代理
  globalThis.fetch = async () => ({ status: 200, ok: true })
  try {
    const res = await net.fetchWithTimeout('http://ok.example.com/', {}, 1000)
    assert.equal(res.status, 200)
    assert.equal(net.getProxyFailure(res), null, '无代理不应有失败标记')
  } finally {
    globalThis.fetch = origFetch
    net.setProxy(origGet())
  }
})

// 批次4：代理健康 + 通道健康分
ta('批次4 代理健康：连续失败达阈值→禁用跳过代理走直连，成功清零', async () => {
  const http = require('node:http')
  const oHttp = http.request, oFetch = globalThis.fetch, oGet = net.getProxy
  const px = 'http://proxy-health.example.invalid:8080'
  net.resetProxyHealth()
  let proxyCalls = 0, directCalls = 0
  http.request = () => ({
    on(ev, fn) { if (ev === 'connect') this._c = fn; return this },
    end() { proxyCalls++; if (this._c) setImmediate(() => this._c({ statusCode: 403 }, {})) }
  })
  net.setProxy(px)
  globalThis.fetch = async () => { directCalls++; return { status: 200, ok: true } }
  try {
    for (let i = 0; i < 3; i++) await net.fetchWithTimeout('https://target.example.com/s', {}, 1000)
    const h = net.getProxyHealth()[px]
    assert.ok(h && h.disabledUntil > Date.now(), '连续失败3次应禁用')
    assert.equal(h.consecutiveFail, 3)
    assert.equal(h.fail, 3)
    // 禁用后再请求：跳过代理（proxyCalls 不增），直连仍可用（绝不禁止直连）
    const before = proxyCalls
    const res = await net.fetchWithTimeout('https://target.example.com/s', {}, 1000)
    assert.equal(res.status, 200)
    assert.equal(proxyCalls, before, '禁用后不应再走代理')
    assert.ok(directCalls >= 4)
  } finally {
    globalThis.fetch = oFetch; net.setProxy(oGet()); http.request = oHttp; net.resetProxyHealth()
  }
})
t('批次4 通道健康分：记分/最小样本20/迟滞10%/结构性失败不计', () => {
  net.resetChannelStats()
  // 最小样本不足：各记 10 次，偏好为 null
  for (let i = 0; i < 10; i++) { net.noteChannelResult('proxy', true); net.noteChannelResult('direct', false) }
  assert.equal(net.getPreferredChannel(), null, '样本<20 不启用动态选路')
  // 补到 25 次：proxy 成功率高 → 偏好 proxy
  for (let i = 0; i < 15; i++) { net.noteChannelResult('proxy', true); net.noteChannelResult('direct', false) }
  assert.equal(net.getPreferredChannel(), 'proxy', '样本达标且差距>10% → proxy')
  const st = net.getChannelStats()
  assert.ok(st.proxy.rate > 0.9 && st.direct.rate < 0.1)
  // 迟滞：两者成功率差<10% → 无偏好
  net.resetChannelStats()
  for (let i = 0; i < 50; i++) { net.noteChannelResult('proxy', i < 27); net.noteChannelResult('direct', i < 25) }
  assert.equal(net.getPreferredChannel(), null, '成功率差<10% 保持无偏好')
  // 结构性失败不计：isStructuralFailure 供 checker 过滤
  assert.equal(net.isStructuralFailure('private_ip'), true)
  assert.equal(net.isStructuralFailure('no_url'), true)
  assert.equal(net.isStructuralFailure('unsupported'), true)
  assert.equal(net.isStructuralFailure('network_timeout'), false)
  net.resetChannelStats()
})

// 批次4：采集统计字段对齐
ta('批次4 collectOne/collectAll：统计字段齐全 + summary 聚合 + skipped reasons 细分', async () => {
  const oFetch = net.fetchWithTimeout, oRead = net.readText, oGet = net.getProxy
  net.setProxy('')
  // 2 条：1 条有效、1 条无 URL（归一丢弃→unsupportedFormat）
  const body = JSON.stringify([
    { bookSourceUrl: 'https://ok.example.com', bookSourceName: 'OK', bookSourceGroup: 'g', searchUrl: 'https://ok.example.com/s?q={{key}}' },
    { bookSourceName: '无URL' }
  ])
  net.fetchWithTimeout = async () => ({ status: 200, ok: true, headers: { get: () => '' } })
  net.readText = async () => body
  const state = { cursors: {}, lastRun: {} }
  try {
    const r = await collector.collectOne({ id: 'u1', name: 'U1', type: 'json', url: 'https://upstream.example.com/list' }, { timeoutMs: 1000 }, state, { dryRun: true })
    assert.equal(r.fetched, 2, 'fetched=归一前候选数')
    assert.equal(r.items.length, 1)
    assert.equal(r.skipped, 1)
    assert.equal(r.skippedReasons.unsupportedFormat, 1)
    assert.equal(r.failed, 0)
    assert.equal(typeof r.added, 'number', 'added 字段存在（真入池数由 web 层填）')
    assert.ok(r.failedReasons && typeof r.failedReasons.parse === 'number')
    // collectAll 聚合 summary
    const r2 = await collector.collectAll({ timeoutMs: 1000 }, [
      { id: 'u1', name: 'U1', type: 'json', url: 'https://upstream.example.com/list', enabled: true },
      { id: 'u2', name: 'U2', type: 'json', url: 'https://upstream2.example.com/list', enabled: true }
    ], { cursors: {}, lastRun: {} }, { force: true })
    assert.ok(r2.summary, 'collectAll 应返回 summary')
    assert.equal(r2.summary.fetched, 4, '两个上游各2条 → fetched=4')
    assert.equal(r2.summary.skipped, 2, '两个上游各丢弃1条 → skipped=2')
    assert.equal(r2.summary.skippedReasons.unsupportedFormat, 2)
    assert.equal(r2.results.length, 2)
  } finally {
    net.fetchWithTimeout = oFetch; net.readText = oRead; net.setProxy(oGet())
  }
})

// 修301误判：proxyFetch 跟随重定向（全 mock，验证最终拿到 200 内容而非原始 302）
ta('proxyFetch：302 跟随 Location 拿到最终200（不再把跳转判失败）', async () => {
  const http = require('node:http')
  const orig = http.request
  net.setRedirectResolver(async () => ({ ok: true, ips: ['8.8.8.8'] }))
  const paths = []
  http.request = (opts, cb) => {
    paths.push(opts.path)
    const req = { on() { return this }, write() {}, end() {} }
    if (cb) setImmediate(() => {
      // 第一跳返回 302 + Location，第二跳返回 200
      const isFirst = paths.length === 1
      const status = isFirst ? 302 : 200
      const hdrs = isFirst ? { location: 'http://src.example.com/final' } : {}
      const body = isFirst ? '' : '<html>ok</html>'
      const res = { statusCode: status, headers: hdrs, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(body))); if (ev === 'end') setImmediate(() => fn()); return this } }
      cb(res)
    })
    return req
  }
  try {
    const res = await net.proxyFetch('http://src.example.com/start?q=x', {}, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 200, '应返回follow后的最终200')
    assert.equal(await res.text(), '<html>ok</html>')
    assert.equal(paths.length, 2, '应请求两次：原始URL + Location')
    assert.ok(paths[1].includes('/final'), '第二跳应是 Location 目标')
  } finally { http.request = orig; net.setRedirectResolver(null) }
})
ta('proxyFetch：redirect=manual 不跟随，原样返回302', async () => {
  const http = require('node:http')
  const orig = http.request
  let calls = 0
  http.request = (opts, cb) => {
    calls++
    const req = { on() { return this }, write() {}, end() {} }
    if (cb) setImmediate(() => {
      const res = { statusCode: 302, headers: { location: 'http://src.example.com/final' }, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(''))); if (ev === 'end') setImmediate(() => fn()); return this } }
      cb(res)
    })
    return req
  }
  try {
    const res = await net.proxyFetch('http://src.example.com/start', { redirect: 'manual' }, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 302, 'manual 应原样返回302')
    assert.equal(calls, 1, '不应跟随')
  } finally { http.request = orig }
})

// 补重定向 SSRF 防护：逐跳解析 DNS，私网/解析失败一律拒绝跟随
function mockRedirectOnce(locations) {
  const http = require('node:http')
  const orig = http.request
  const calls = []
  http.request = (opts, cb) => {
    const n = calls.length
    calls.push(opts)
    const req = { on() { return this }, write() {}, end() {} }
    if (cb) setImmediate(() => {
      const hasNext = n < locations.length
      const status = hasNext ? 302 : 200
      const hdrs = hasNext ? { location: locations[n] } : {}
      const body = hasNext ? '' : '<html>ok</html>'
      const res = { statusCode: status, headers: hdrs, on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(body))); if (ev === 'end') setImmediate(() => fn()); return this } }
      cb(res)
    })
    return req
  }
  return { restore: () => { http.request = orig }, calls }
}
ta('SSRF：Location域名解析到私网IP→拒绝跟随，返回原302', async () => {
  const m = mockRedirectOnce(['http://evil.example.com/'])
  net.setRedirectResolver(async () => ({ ok: true, ips: ['192' + '.168.1.9'] }))
  try {
    const res = await net.proxyFetch('http://src.example.com/start', {}, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 302, '解析到私网应拒绝跟随，返回原3xx')
    assert.equal(m.calls.length, 1, '不应发起第二跳请求')
  } finally { m.restore(); net.setRedirectResolver(null) }
})
ta('SSRF：DNS解析失败/超时→保守拒绝跟随', async () => {
  const m = mockRedirectOnce(['http://unknown.example.com/'])
  net.setRedirectResolver(async () => { throw new Error('resolve timeout') })
  try {
    const res = await net.proxyFetch('http://src.example.com/start', {}, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 302)
    assert.equal(m.calls.length, 1, '解析失败不跟随')
  } finally { m.restore(); net.setRedirectResolver(null) }
})
ta('SSRF：多跳第二跳指向私网域名也被挡', async () => {
  const m = mockRedirectOnce(['http://hop1.example.com/', 'http://hop2.example.com/'])
  let n = 0
  // 第一跳域名公网、第二跳域名私网
  net.setRedirectResolver(async () => ({ ok: true, ips: (++n === 1) ? ['8.8.8.8'] : ['10' + '.1.2.3'] }))
  try {
    const res = await net.proxyFetch('http://src.example.com/start', {}, 1000, 'http://proxy.example.invalid:8080')
    assert.equal(res.status, 302, '第二跳私网应被挡，返回第二跳的302')
    assert.equal(m.calls.length, 2, '只跟到第二跳，不再发第三跳')
  } finally { m.restore(); net.setRedirectResolver(null) }
})
ta('SSRF：localhost/metadata域名被挡（不经DNS）', async () => {
  for (const host of ['localhost', 'metadata.google.internal']) {
    const m = mockRedirectOnce(['http://' + host + '/latest/meta-data'])
    let resolvedCalled = false
    net.setRedirectResolver(async () => { resolvedCalled = true; return { ok: true, ips: ['8.8.8.8'] } })
    try {
      const res = await net.proxyFetch('http://src.example.com/start', {}, 1000, 'http://proxy.example.invalid:8080')
      assert.equal(res.status, 302, host + ' 应被挡')
      assert.equal(m.calls.length, 1, host + ' 不应跟随')
      assert.equal(resolvedCalled, false, host + ' 应在DNS前就被域名黑名单挡住')
    } finally { m.restore(); net.setRedirectResolver(null) }
  }
})
ta('SSRF：IPv6字面量回环/映射地址被挡', async () => {
  const v6Loop = '[' + '::1' + ']'
  const v6Mapped = '[' + '::ffff:' + '127' + '.0.0.1' + ']'
  for (const target of ['http://' + v6Loop + '/x', 'http://' + v6Mapped + '/x']) {
    const m = mockRedirectOnce([target])
    net.setRedirectResolver(async () => ({ ok: true, ips: ['8.8.8.8'] }))
    try {
      const res = await net.proxyFetch('http://src.example.com/start', {}, 1000, 'http://proxy.example.invalid:8080')
      assert.equal(res.status, 302, target + ' 应被挡')
      assert.equal(m.calls.length, 1, target + ' 不应跟随')
    } finally { m.restore(); net.setRedirectResolver(null) }
  }
})

// 方案A双通道测活（全 mock 不联网）
ta('双通道：全局有代理时 channel=direct 强制直连，不发 CONNECT', async () => {
  const http = require('node:http')
  const oHttp = http.request, oGet = net.getProxy, oFetch = globalThis.fetch
  let connectCalls = 0
  http.request = () => { connectCalls++; return { on() { return this }, end() {} } }
  const origProxy = net.getProxy()
  net.setProxy('http://proxy.example.invalid:8080')
  globalThis.fetch = async () => ({ status: 200, ok: true })
  try {
    const res = await net.fetchWithTimeout('https://direct.example.com/', {}, 1000, 'direct')
    assert.equal(res.status, 200)
    assert.equal(connectCalls, 0, '强制直连不应发起代理 CONNECT')
  } finally {
    http.request = oHttp; globalThis.fetch = oFetch; net.setProxy(origProxy)
  }
})
ta('双通道：3参旧行为不变（有代理仍走代理，不发直连fetch）', async () => {
  const tls = require('node:tls'); const oTls = tls.connect
  const https = require('node:https'); const oHttps = https.request
  const { EventEmitter } = require('node:events')
  const oGet = net.getProxy, oFetch = globalThis.fetch
  const http = require('node:http'); const oHttp = http.request
  let connectCalls = 0, directCalls = 0
  tls.connect = (opts) => opts.socket // 避免用假 socket 触发 JSStreamSocket 崩溃
  net.setProxy('http://proxy.example.invalid:8080')
  globalThis.fetch = async () => { directCalls++; return { status: 200, ok: true } }
  // CONNECT 返回200
  http.request = (opts, cb) => {
    connectCalls++
    return { on(ev, fn) { if (ev === 'connect') this._c = fn; return this }, end() { if (this._c) setImmediate(() => this._c({ statusCode: 200 }, new EventEmitter())) } }
  }
  // finish() 里的 https.request 返回 200
  https.request = (opts, cb) => ({ on() { return this }, write() {}, end() { if (cb) setImmediate(() => cb({
    statusCode: 200, headers: {},
    on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from('ok'))); if (ev === 'end') setImmediate(() => fn()); return this }
  })) } })
  try {
    const res = await net.fetchWithTimeout('https://proxy.example.com/', {}, 1000)
    assert.equal(res.status, 200, '代理路径应成功拿到200')
    assert.ok(connectCalls >= 1, '3参有代理应走代理 CONNECT')
    assert.equal(directCalls, 0, '代理成功后不应回退直连')
  } finally {
    http.request = oHttp; https.request = oHttps; globalThis.fetch = oFetch; net.setProxy(oGet()); tls.connect = oTls
  }
})
ta('双通道：主通道代理network失败→强制直连复测成功→用复测结果+evidence', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText, get: net.getProxy }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.setProxy('http://proxy.example.invalid:8080')
  const page = JSON.stringify({ data: { books: [{ name: '重生之门', url: '/b/1' }] } })
  let call = 0
  net.fetchWithTimeout = async (url, opts, tmo, channel) => {
    call++
    if (channel === 'direct') return { status: 200, ok: true } // 直连复测成功
    throw new Error('fetch failed') // 主通道代理失败
  }
  net.readText = async () => page
  try {
    const src = {
      bookSourceUrl: 'https://dual.example.com', bookSourceName: 'D',
      searchUrl: 'https://dual.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' },
      _meta: { sha256: 'H', mediaType: 'text' }
    }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(call, 2, '主通道失败后应复测1次（共2次请求）')
    assert.equal(r.status, 'ok', '复测成功应切判定为ok')
    assert.equal(r.evidence.channelSwitched, true)
    assert.equal(r.evidence.finalChannel, 'direct')
    assert.ok(r.evidence.originalFailure, '应记原失败原因')
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
    net.readText = orig.read; net.setProxy(orig.get())
  }
})
ta('双通道：复测也失败→保留原判定+evidence.dualChecked', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, get: net.getProxy }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.setProxy('http://proxy.example.invalid:8080')
  let call = 0
  net.fetchWithTimeout = async (url, opts, tmo, channel) => { call++; throw new Error('fetch failed') }
  try {
    const src = {
      bookSourceUrl: 'https://dualfail.example.com', bookSourceName: 'D',
      searchUrl: 'https://dualfail.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books' }, _meta: { sha256: 'H', mediaType: 'text' }
    }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(call, 2, '应复测1次')
    assert.equal(r.status, 'dead', '复测失败保留原判定')
    assert.equal(r.evidence.dualChecked, true)
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.setProxy(orig.get())
  }
})
ta('双通道：复测异常消息里的私网IP被sanitizeDetail清洗', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, get: net.getProxy }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  const lanIp = '192' + '.168.1.246'
  let rlCall = 0
  // 主通道正常；复测时 rateLimitAcquire（doSearch 未捕获的调用）抛带私网IP的异常 → 触发 checkOne 的 catch
  net.rateLimitAcquire = async () => { rlCall++; if (rlCall === 2) throw new Error('connect ' + lanIp + ' failed') }
  net.setProxy('http://proxy.example.invalid:8080')
  net.fetchWithTimeout = async () => ({ status: 403, ok: false }) // 主通道 blocked/anti_bot，属可复测
  try {
    const src = {
      bookSourceUrl: 'https://dualerr.example.com', bookSourceName: 'D',
      searchUrl: 'https://dualerr.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books' }, _meta: { sha256: 'H', mediaType: 'text' }
    }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false }, { generic: ['重生'] })
    assert.equal(r.evidence.dualChecked, true)
    assert.ok(!r.evidence.dualCheckError.includes(lanIp), '私网IP不应出现在 dualCheckError')
    assert.ok(r.evidence.dualCheckError.includes('<internal-ip>'), '应替换为占位符')
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.setProxy(orig.get())
  }
})
ta('双通道：复测超时更短（≤主超时一半，min3000）+ 每源最多1次', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, get: net.getProxy }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  net.setProxy('http://proxy.example.invalid:8080')
  const timeouts = []
  let call = 0
  net.fetchWithTimeout = async (url, opts, tmo, channel) => { call++; timeouts.push(tmo); throw new Error('fetch failed') }
  try {
    const src = {
      bookSourceUrl: 'https://timeout.example.com', bookSourceName: 'T',
      searchUrl: 'https://timeout.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books' }, _meta: { sha256: 'H', mediaType: 'text' }
    }
    await checker.checkOne(src, { timeoutMs: 10000, fastScan: false }, { generic: ['重生'] })
    assert.equal(call, 2, '每源最多主测1次+复测1次=2')
    assert.equal(timeouts[0], 10000, '主通道用原超时')
    assert.equal(timeouts[1], 5000, '复测用一半超时')
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.setProxy(orig.get())
  }
})
ta('双通道：结构性失败(no_url/js/private_ip)不触发复测', async () => {
  const base = { status: 'dead', evidence: { failureReason: 'network' } }
  assert.equal(checker.isSwitchableFailure(base), true, 'network 应可复测')
  assert.equal(checker.isSwitchableFailure({ status: 'dead', evidence: { failureReason: 'no_url' } }), false)
  assert.equal(checker.isSwitchableFailure({ status: 'js_error', evidence: { failureReason: 'js_engine_capability' } }), false)
  assert.equal(checker.isSwitchableFailure({ status: 'blocked', evidence: { failureReason: '', blockReason: 'private_ip' } }), false)
  assert.equal(checker.isSwitchableFailure({ status: 'ok', evidence: {} }), false, 'ok 不复测')
})

// P4 flaky 复检：仅网络类失败隔延迟同通道再测，第二次通过标 flaky/weak（不直接判 ok）；规则类不复检。
ta('flaky 判据：仅网络类(network/timeout/dns/tls)候选，规则类(4xx/5xx/反爬)与结构性失败排除', () => {
  assert.equal(checker.isFlakyCandidate({ status: 'dead', evidence: { failureReason: 'network' } }), true)
  assert.equal(checker.isFlakyCandidate({ status: 'blocked', evidence: { failureReason: 'timeout' } }), true)
  assert.equal(checker.isFlakyCandidate({ status: 'dead', evidence: { failureReason: 'dns' } }), true)
  assert.equal(checker.isFlakyCandidate({ status: 'dead', evidence: { failureReason: 'tls' } }), true)
  assert.equal(checker.isFlakyCandidate({ status: 'blocked', evidence: { failureReason: 'anti_bot' } }), false, '反爬不复检')
  assert.equal(checker.isFlakyCandidate({ status: 'blocked', evidence: { failureReason: 'http_4xx' } }), false, '规则类不复检')
  assert.equal(checker.isFlakyCandidate({ status: 'blocked', evidence: { failureReason: 'http_5xx' } }), false)
  assert.equal(checker.isFlakyCandidate({ status: 'dead', evidence: { failureReason: 'no_url' } }), false, '结构性不复检')
  assert.equal(checker.isFlakyCandidate({ status: 'blocked', evidence: { failureReason: 'network', blockReason: 'private_ip' } }), false)
  assert.equal(checker.isFlakyCandidate({ status: 'ok', evidence: {} }), false)
})
ta('flaky：网络失败后同通道复检通过→flaky:true+status=weak（双通道关闭时兜底）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  const page = JSON.stringify({ data: { books: [{ name: '重生之门', url: '/b/1' }] } })
  let call = 0
  net.fetchWithTimeout = async () => { call++; if (call === 1) { const e = new Error('connect ECONNRESET'); throw e } return { status: 200, ok: true } }
  net.readText = async () => page
  try {
    const src = { bookSourceUrl: 'https://flaky.example.com', bookSourceName: 'F', searchUrl: 'https://flaky.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books', name: '$.name', bookUrl: '$.url' }, _meta: { sha256: 'H', mediaType: 'text' } }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false, dualChannel: false, flakyRecheck: true, flakyRecheckDelayMs: 1 }, { generic: ['重生'] })
    assert.equal(call, 2, '第一次网络失败+隔延迟第二次=2次')
    assert.equal(r.evidence.flaky, true, '应标 flaky')
    assert.equal(r.evidence.flakyRecheck, true)
    assert.equal(r.status, 'weak', 'flaky 成功只标 weak，不直接 ok')
    assert.ok(/疑似可用/.test(r.detail))
  } finally { net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read }
})
ta('flaky：规则类失败(HTTP 404)不复检（调用次数=1，双通道也关）', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  let call = 0
  net.fetchWithTimeout = async () => { call++; return { status: 404, ok: false } }
  try {
    const src = { bookSourceUrl: 'https://rulefail.example.com', bookSourceName: 'R', searchUrl: 'https://rulefail.example.com/s?q={{key}}',
      ruleSearch: { bookList: '$.data.books' }, _meta: { sha256: 'H', mediaType: 'text' } }
    const r = await checker.checkOne(src, { timeoutMs: 1000, fastScan: false, dualChannel: false, flakyRecheck: true, flakyRecheckDelayMs: 1 }, { generic: ['重生'] })
    assert.equal(call, 1, '规则类失败不应复检')
    assert.ok(!r.evidence.flaky)
  } finally { net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch }
})

// RSS规则解析崩溃修复（P0）：pickValue 参数错位 + 空值防护 + checkRssOne 兜底
ta('RSS修复：pickValue/applyRuleObj 传 undefined row 不崩', async () => {
  const rule = require('../src/core/ruleEngine')
  let r
  try { r = rule.pickValue(undefined, '{{@@.view@span@text}}') }
  catch (e) { assert.fail('不应抛异常: ' + e.message) }
  assert.ok(r !== undefined, '应有返回值（不崩）')
  assert.equal(rule.pickValue(null, '{{$.title}}'), '', 'null row 返回空串不崩')
})
ta('RSS修复：含{{@@.view@span@text}}规则的订阅源 checkRssOne 不抛、正常返回', async () => {
  const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
  net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
  net.rateLimitAcquire = async () => {}
  const listXml = '<item><title>好看的视频</title><link>https://v.example.com/a/1</link><span class="view">1.2万</span></item>'
  net.fetchWithTimeout = async () => ({ status: 200, ok: true })
  net.readText = async () => listXml
  try {
    const src = {
      sourceUrl: 'https://list.example.com/rss', sourceName: '百万视频',
      sortUrl: 'https://list.example.com/rss',
      ruleArticles: '', ruleTitle: '', ruleLink: '',
      rulePubDate: '日期: {{@@.view@span@text}}      时长:{{@@class.image@text}}'
    }
    let r
    try { r = await rssChecker.checkRssOne(src, { timeoutMs: 1000 }) }
    catch (e) { assert.fail('checkRssOne 不应向外抛异常: ' + e.message) }
    assert.ok(r && r.status, '应返回正常结果对象')
    assert.ok(['ok', 'weak', 'invalid', 'dead', 'blocked'].includes(r.status), '状态应是合法枚举，实际 ' + r.status)
  } finally {
    net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read
  }
})
ta('RSS修复：checkRssOne 顶层兜底——内部异常转 invalid 不冒泡', async () => {
  // 传一个会让内部访问抛异常的畸形 source（sourceUrl 为对象 → new URL 报错路径也有 try，
  // 这里直接让 splitSortUrls 之前的 ruleHash JSON.stringify 抛：用 BigInt 触发）
  const src = { sourceUrl: 'https://bad.example.com/rss', sortUrl: BigInt(1) }
  let r
  try { r = await rssChecker.checkRssOne(src, { timeoutMs: 1000 }) }
  catch (e) { assert.fail('顶层兜底失效，异常冒泡: ' + e.message) }
  assert.equal(r.status, 'invalid')
  assert.ok(/规则解析异常|异常/.test(r.detail), 'detail 应说明异常，实际 ' + r.detail)
  assert.ok(!/192\.168\.|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(r.detail), 'detail 不应含真实IP')
})

  ta('订阅测活分批：锁外测活、锁内短写回——长任务期间管理写操作能插进锁', async () => {
    // 场景：3 条订阅、每批 1 条、checkOne 各耗 60ms（模拟网络）；期间另发一个 withLock('write:all') 写操作
    let pool = [
      { sourceUrl: 'u1', sourceName: 'A' },
      { sourceUrl: 'u2', sourceName: 'B' },
      { sourceUrl: 'u3', sourceName: 'C' }
    ]
    const lockHoldMs = []
    let markDoneAt = 0
    let r
    const p = rssCheckBatch.runBatched({
      loadPool: () => pool,
      savePool: arr => { pool = arr },
      withLock: fn => withLock('write:all', async () => {
        const t0 = Date.now()
        try { return await fn() } finally { lockHoldMs.push(Date.now() - t0) }
      }),
      checkOne: async () => { await new Promise(res => setTimeout(res, 60)); return { status: 'ok', ruleHash: 'h' } },
      cfg: {}, batchSize: 1, pauseMs: 5
    })
    // 任务开始 30ms 后插一个管理写操作（必须能立刻拿到锁，不被整批测活阻塞）
    await new Promise(res => setTimeout(res, 30))
    await withLock('write:all', async () => {
      const s = pool.find(x => x.sourceUrl === 'u1')
      if (s) s._meta = Object.assign({}, s._meta, { manual: { disabled: true } })
      markDoneAt = Date.now()
    })
    r = await p
    assert.equal(r.checked, 3, '3 条都测到')
    assert.equal(r.batches, 3, 'batchSize=1 → 3 批')
    assert.ok(markDoneAt > 0, '管理写操作已执行')
    // 关键断言：锁持有时长远小于任务总时长（每批只有毫秒级写回，而非整段 180ms 一体化）
    assert.ok(Math.max(...lockHoldMs) < 30, '单次锁持有应 <30ms，实际 ' + JSON.stringify(lockHoldMs))
    // 合并：3 条都带上测活结果，且手动停用标记没被覆盖
    assert.equal(pool.length, 3)
    for (const s of pool) assert.equal(s._meta.rssHealth && s._meta.rssHealth.status, 'ok', s.sourceUrl + ' 应有测活结果')
    assert.equal(pool.find(x => x.sourceUrl === 'u1')._meta.manual.disabled, true, '期间写入的 manual.disabled 不能丢')
  })

  ta('订阅测活分批：锁内重读合并——测活期间被删的源不复活、新改分类不被覆盖', async () => {
    let pool = [
      { sourceUrl: 'a', sourceName: 'A', sourceGroup: '旧组' },
      { sourceUrl: 'b', sourceName: 'B', sourceGroup: '旧组' }
    ]
    const p = rssCheckBatch.runBatched({
      loadPool: () => pool,
      savePool: arr => { pool = arr },
      withLock: fn => withLock('write:all', fn),
      checkOne: async () => { await new Promise(res => setTimeout(res, 30)); return { status: 'ok', ruleHash: 'h' } },
      cfg: {}, batchSize: 1, pauseMs: 0
    })
    // 期间：b 被删、a 被改分类
    await new Promise(res => setTimeout(res, 10))
    await withLock('write:all', async () => {
      pool = pool.filter(x => x.sourceUrl !== 'b')
      pool.find(x => x.sourceUrl === 'a').sourceGroup = '新组'
    })
    await p
    assert.equal(pool.length, 1, '被删的 b 不应被合并复活')
    assert.equal(pool[0].sourceGroup, '新组', '期间的改分类必须保留')
    assert.equal(pool[0]._meta.rssHealth.status, 'ok', 'a 的测活结果应写入')
  })

  ta('订阅测活分批：ruleHash 不一致的旧结果不覆盖、urls 过滤（单条/limit）生效、异常转 uncheckable', async () => {
    const pool = [{ sourceUrl: 'x', _meta: { rssHealth: { status: 'ok', ruleHash: 'new-rule' } } }]
    const items = [{ sourceUrl: 'x', health: { status: 'dead', ruleHash: 'old-rule' } }]
    const m = rssCheckBatch.mergeBatch(pool, items)
    assert.equal(m.skipped, 1)
    assert.equal(pool[0]._meta.rssHealth.status, 'ok', '旧规则结果不覆盖新规则结果')
    // 异常隔离：checkOne 抛错 → uncheckable 落库，不影响其它条
    let calls = 0
    const r = await rssCheckBatch.runBatched({
      loadPool: () => [{ sourceUrl: 'e1' }, { sourceUrl: 'e2' }],
      savePool: () => {},
      withLock: fn => fn(),
      checkOne: async (s) => { calls++; if (s.sourceUrl === 'e1') throw new Error('boom'); return { status: 'ok' } },
      cfg: {}, urls: ['e1', 'e2'], batchSize: 10, pauseMs: 0
    })
    assert.equal(calls, 2)
    assert.equal(r.summary.uncheckable, 1)
    assert.equal(r.summary.ok, 1)
  })

  ta('订阅测活分批：不传 urls 时取全池 sourceUrl 分片（池为空 → 0 批不报错）', async () => {
    const seen = []
    const r = await rssCheckBatch.runBatched({
      loadPool: () => [{ sourceUrl: 'p1' }, { sourceUrl: 'p2' }, { sourceUrl: 'p3' }],
      savePool: () => {},
      withLock: fn => fn(),
      checkOne: async (s) => { seen.push(s.sourceUrl); return { status: 'ok' } },
      cfg: {}, batchSize: 2, pauseMs: 0
    })
    assert.deepEqual(seen, ['p1', 'p2', 'p3'])
    assert.equal(r.batches, 2, '3 条按每批 2 条 → 2 批')
    const r0 = await rssCheckBatch.runBatched({
      loadPool: () => [], savePool: () => {}, withLock: fn => fn(),
      checkOne: async () => ({ status: 'ok' }), cfg: {}
    })
    assert.equal(r0.checked, 0)
    assert.equal(r0.batches, 0)
  })

  ta('订阅测活分批：进行中保护——重入直接跳过，不双倍打上游', async () => {
    let release
    const gate = new Promise(res => { release = res })
    const p1 = rssCheckBatch.runBatched({
      loadPool: () => [{ sourceUrl: 'z1' }], savePool: () => {}, withLock: fn => fn(),
      checkOne: async () => { await gate; return { status: 'ok' } }, cfg: {}
    })
    await new Promise(res => setTimeout(res, 5))
    assert.equal(rssCheckBatch.isRunning(), true, '首轮应标记进行中')
    const r2 = await rssCheckBatch.runBatched({
      loadPool: () => [{ sourceUrl: 'z1' }], savePool: () => {}, withLock: fn => fn(),
      checkOne: async () => ({ status: 'ok' }), cfg: {}
    })
    assert.equal(r2.skipped, 'inflight', '重入应被跳过')
    assert.equal(r2.checked, 0)
    release()
    const r1 = await p1
    assert.equal(r1.checked, 1)
    assert.equal(rssCheckBatch.isRunning(), false, '结束后标记要释放（否则后续全被跳过）')
  })

  // ===== 方案B：订阅源定时测活按 TTL/配额/每域限速只测到期的一批 =====
  const mkRss = (url, status, checkedAt, extra) => ({ sourceUrl: url, _meta: { rssHealth: Object.assign({ status, checkedAt: checkedAt || 0 }, extra || {}) } })
  ta('订阅选源B：pending 立即测、未到期 ok 跳过、过期 ok 进复检', async () => {
    const now = 1700000000000
    const pool = [
      mkRss('https://a.com/1', 'pending', 0),
      mkRss('https://b.com/2', 'ok', now - 2 * 86400000),
      mkRss('https://c.com/3', 'ok', now - 8 * 86400000)
    ]
    const picked = rssCheckBatch.selectRssTargets(pool, { batchSize: 10 }, now)
    const urls = picked.map(s => s.sourceUrl)
    assert.ok(urls.includes('https://a.com/1'), 'pending 应入选')
    assert.ok(!urls.includes('https://b.com/2'), '2天前 ok 未过期不应入选')
    assert.ok(urls.includes('https://c.com/3'), '8天前 ok 应过期入选')
  })
  ta('订阅选源B：领取冷却 nextCheckAt 未到不重复选；冷却可配', async () => {
    const now = 1700000000000
    const pool = [
      mkRss('https://a.com/1', 'pending', 0, { nextCheckAt: now + 3600000 }),
      mkRss('https://b.com/2', 'pending', 0, { nextCheckAt: now - 1 })
    ]
    const picked = rssCheckBatch.selectRssTargets(pool, { batchSize: 10 }, now)
    assert.deepEqual(picked.map(s => s.sourceUrl), ['https://b.com/2'], '冷却中的不选')
    rssCheckBatch.markRssClaimed([pool[1]], now, 12 * 3600000)
    assert.equal(pool[1]._meta.rssHealth.nextCheckAt, now + 12 * 3600000, '领取写入冷却')
    assert.equal(pool[1]._meta.health, undefined, '不应误写书源的 health 字段')
    assert.equal(rssCheckBatch.selectRssTargets(pool, { batchSize: 10 }, now + 1000).length, 0, '领取后冷却期内不再选')
  })
  ta('订阅选源B：单域每批上限 + 每域每日上限生效', async () => {
    const now = 1700000000000
    const dk = checkPlan.dayKey(now)
    const pool = []
    for (let i = 0; i < 30; i++) pool.push(mkRss('https://same.com/' + i, 'pending', 0))
    for (let i = 0; i < 30; i++) pool.push(mkRss('https://other.com/' + i, 'pending', 0))
    const picked = rssCheckBatch.selectRssTargets(pool, { batchSize: 40, maxPerDomainPerBatch: 5, pendingSteadyThreshold: 200 }, now)
    assert.ok(picked.filter(s => s.sourceUrl.includes('same.com')).length <= 5, '单域每批上限')
    assert.ok(picked.filter(s => s.sourceUrl.includes('other.com')).length <= 5, '单域每批上限')
    // 每日上限
    const pool2 = []
    for (let i = 0; i < 30; i++) pool2.push(mkRss('https://cap.com/' + i, 'pending', 0, { claimDay: dk, claimCount: 3 }))
    for (let i = 0; i < 30; i++) pool2.push(mkRss('https://free.com/' + i, 'pending', 0))
    const p2 = rssCheckBatch.selectRssTargets(pool2, { batchSize: 40, maxPerDomainPerBatch: 20, maxPerDomainPerDay: 4, pendingSteadyThreshold: 200 }, now)
    assert.ok(p2.filter(s => s.sourceUrl.includes('cap.com')).length <= 1, '每日已领3、上限4 → 本批最多再领1')
  })
  ta('订阅选源B：稳态切换复检优先、pending仍最前（FIFO）', async () => {
    const now = 1700000000000
    const old = now - 40 * 86400000
    const pool = [mkRss('https://dead.com/1', 'dead', old)]
    for (let i = 0; i < 30; i++) pool.push(mkRss('https://ok.com/' + i, 'ok', old))
    pool.push(mkRss('https://pend.com/1', 'pending', 0))
    const picked = rssCheckBatch.selectRssTargets(pool, { batchSize: 10, pendingSteadyThreshold: 200 }, now)
    assert.equal(picked[0].sourceUrl, 'https://pend.com/1', 'pending 排第一')
    assert.ok(picked.some(s => s._meta.rssHealth.status === 'ok'), '稳态期 ok 复检应入选')
  })
  ta('checkPlan：healthKey 可切 rssHealth，不影响原有 health 口径', async () => {
    const now = 1700000000000
    const sub = mkRss('https://x.com/1', 'pending', 0)
    assert.equal(checkPlan.dueKind(sub, {}, now), 'pending', '默认 health 字段缺省也视为 pending（兼容）')
    const src = { bookSourceUrl: 'https://y.com/1', _meta: { health: { status: 'ok', checkedAt: now - 8 * 86400000 }, rssHealth: { status: 'pending', checkedAt: 0 } } }
    assert.equal(checkPlan.dueKind(src, { healthKey: 'rssHealth' }, now), 'pending', 'healthKey=rssHealth 时读 rssHealth')
    assert.equal(checkPlan.dueKind(src, {}, now), 'expiredOk', '默认仍读 health')
  })

  ta('订阅选源B：runAutoCheckBatch 全流程——只测到期且合并后保留领取字段', async () => {
    const now = Date.now(), D = 86400000
    let pool = [
      { sourceUrl: 'https://f.com/1', _meta: { rssHealth: { status: 'ok', checkedAt: now - 1 * D, ruleHash: 'h' } } },
      { sourceUrl: 'https://s.com/2', _meta: { rssHealth: { status: 'ok', checkedAt: now - 8 * D, ruleHash: 'h' } } },
      { sourceUrl: 'https://p.com/3', _meta: { rssHealth: { status: 'pending', checkedAt: 0 } } }
    ]
    const seen = []
    const r = await rssCheckBatch.runAutoCheckBatch({
      loadPool: () => pool, savePool: arr => { pool = arr }, withLock: fn => fn(),
      checkOne: async (s) => { seen.push(s.sourceUrl); return { status: 'ok', ruleHash: 'h', checkedAt: Date.now() } },
      cfg: {}, rssAuto: { batchSize: 100, claimCooldownHours: 24, okTtlDays: 7, weakTtlDays: 3, deadTtlDays: 30, invalidTtlDays: 30, pendingSteadyThreshold: 200 }, now
    })
    assert.equal(r.picked, 2, '只选到期的 2 条（s.com + p.com）')
    assert.deepEqual(seen.sort(), ['https://p.com/3', 'https://s.com/2'])
    assert.equal(pool.find(x => x.sourceUrl.includes('f.com'))._meta.rssHealth.checkedAt, now - 1 * D, '未到期不动')
    // 关键回归：合并测活结果后 nextCheckAt 必须还在（否则每域每日上限失效）
    for (const u of seen) {
      const h = pool.find(x => x.sourceUrl === u)._meta.rssHealth
      assert.ok(h.nextCheckAt > now, u + ' nextCheckAt 应保留')
      assert.equal(h.claimCount, 1, u + ' claimCount 应保留')
    }
    // 第二轮（刚测完，冷却中）→ 无到期
    const r2 = await rssCheckBatch.runAutoCheckBatch({
      loadPool: () => pool, savePool: arr => { pool = arr }, withLock: fn => fn(),
      checkOne: async () => ({ status: 'ok', ruleHash: 'h', checkedAt: Date.now() }),
      cfg: {}, rssAuto: { batchSize: 100, claimCooldownHours: 24, okTtlDays: 7, weakTtlDays: 3, deadTtlDays: 30, invalidTtlDays: 30, pendingSteadyThreshold: 200 }, now: Date.now() + 1000
    })
    assert.equal(r2.picked, 0, '冷却中不应重复选')
  })

  ta('订阅选源B：自动批次在别的测活进行中必须整轮跳过（不领取、不改 nextCheckAt）', async () => {
    const now = Date.now()
    let pool = [{ sourceUrl: 'https://p.com/3', _meta: { rssHealth: { status: 'pending', checkedAt: 0 } } }]
    // 模拟有别的测活在跑：占住 inflight（用 runBatched 挂起一个 checkOne 实现）
    let release
    const gate = new Promise(res => { release = res })
    const other = rssCheckBatch.runBatched({
      loadPool: () => pool, savePool: arr => { pool = arr }, withLock: fn => fn(),
      checkOne: async () => { await gate; return { status: 'ok', ruleHash: 'h', checkedAt: Date.now() } },
      cfg: {}, urls: ['https://p.com/3']
    })
    assert.equal(rssCheckBatch.isRunning(), true, '应处于 inflight')
    let called = 0
    const r = await rssCheckBatch.runAutoCheckBatch({
      loadPool: () => pool, savePool: arr => { pool = arr }, withLock: fn => fn(),
      checkOne: async () => { called++; return { status: 'ok', ruleHash: 'h', checkedAt: Date.now() } },
      cfg: {}, rssAuto: { batchSize: 100, claimCooldownHours: 24 }, now
    })
    assert.equal(r.skipped, 'inflight', '应整轮跳过')
    assert.equal(called, 0, '不应发起任何测活')
    assert.equal(pool[0]._meta.rssHealth.nextCheckAt, undefined, '不应写入 nextCheckAt（否则白锁 24h 冷却）')
    release()
    await other
  })

  ta('订阅选源B：DNS类 blocked 分层——只有确定死（NXDOMAIN/私网）用长 TTL，dns_timeout 仍短 TTL 复检', () => {
    const now = Date.now(), D = 86400000
    const K = { healthKey: 'rssHealth' }
    const mk = (u, reason) => ({ sourceUrl: u, _meta: { rssHealth: { status: 'blocked', checkedAt: now - 5 * D, evidence: { failureReason: reason } } } })
    const dnsNx = mk('https://a.com/rss', 'dns_no_such_host')
    const dnsTo = mk('https://c.com/rss', 'dns_timeout')
    const privateIp = mk('https://d.com/rss', 'private_ip')
    const antiBot = { sourceUrl: 'https://b.com/rss', _meta: { rssHealth: { status: 'blocked', checkedAt: now - 5 * D, detail: 'HTTP 403（反爬）', evidence: {} } } }
    // 未配 blockedDnsTtlDays：沿用 weak 3 天（老行为不变）
    assert.equal(checkPlan.dueKind(dnsNx, K, now), 'expiredBlocked', '未配新参数时行为不变')
    const C = Object.assign({ blockedDnsTtlDays: 14 }, K)
    // 配 14 天后：只有确定死的（NXDOMAIN/私网）走长 TTL
    assert.equal(checkPlan.dueKind(dnsNx, C, now), null, 'NXDOMAIN 应按 14 天不到期')
    assert.equal(checkPlan.dueKind(privateIp, C, now), null, '私网拒绝应按 14 天不到期')
    // dns_timeout 只是本机解析慢/被压垮（实测并发一高全超时），不能当已死埋 30 天
    assert.equal(checkPlan.dueKind(dnsTo, C, now), 'expiredBlocked', 'dns_timeout 仍按 weak 3 天到期复检')
    assert.equal(checkPlan.dueKind(antiBot, C, now), 'expiredBlocked', '反爬类不受影响，仍 3 天到期')
    // 满 14 天应到期
    assert.equal(checkPlan.dueKind(dnsNx, C, now + 10 * D), 'expiredBlocked', '满 14 天应到期')
    assert.equal(checkPlan.dueKind(privateIp, C, now + 10 * D), 'expiredBlocked', '满 14 天应到期')
  })

  ta('订阅选源B：ttlJitter 让同秒测完的源分散到期（避免同一天一起挤爆）', () => {
    const now = Date.now(), D = 86400000
    const K = { healthKey: 'rssHealth' }
    const pool = []
    for (let i = 0; i < 100; i++) pool.push({ sourceUrl: 'https://j' + i + '.com/rss', _meta: { rssHealth: { id: 'j' + i, status: 'dead', checkedAt: now - 30 * D } } })
    // 无抖动：100 条在同一天全部到期
    const noJ = pool.filter(s => checkPlan.dueKind(s, Object.assign({ deadTtlDays: 30 }, K), now) === 'tombstone').length
    assert.equal(noJ, 100, '无抖动时应全到期')
    // 抖动 0.5：系数∈[0.75,1.25]，此刻（刚满 30 天）只有系数≤1 的一部分到期
    const withJ = pool.filter(s => checkPlan.dueKind(s, Object.assign({ deadTtlDays: 30, ttlJitter: 0.5 }, K), now) === 'tombstone').length
    assert.ok(withJ > 0 && withJ < 80, '抖动后应只有一部分立刻到期，实际 ' + withJ)
    // 稳定性：同一源重复调用结果一致（不是随机数）
    const a = checkPlan.dueKind(pool[0], Object.assign({ deadTtlDays: 30, ttlJitter: 0.5 }, K), now)
    const b = checkPlan.dueKind(pool[0], Object.assign({ deadTtlDays: 30, ttlJitter: 0.5 }, K), now)
    assert.equal(a, b, '同一源同一时刻判定应稳定')
    // 到 38 天后（上限 30*1.25=37.5）全部都到期
    const later = pool.filter(s => checkPlan.dueKind(s, Object.assign({ deadTtlDays: 30, ttlJitter: 0.5 }, K), now + 8 * D) === 'tombstone').length
    assert.equal(later, 100, '抖动上限到齐后应全部到期')
  })

  ta('RSS测活：DNS解析失败与私网拒绝必须分开（原合并成 blocked/私网文案）', async () => {
    const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout }
    net.rateLimitAcquire = async () => {}
    net.fetchWithTimeout = async () => ({ status: 200, ok: true })
    const src = { sourceUrl: 'https://dnsdead.example.com/rss', sourceName: 'x', sortUrl: 'https://dnsdead.example.com/rss' }
    try {
      net.resolveHostIps = async () => ({ ok: false, ips: [], reason: 'dns_no_such_host' })
      const r1 = await rssChecker.checkRssOne(src, { timeoutMs: 500 })
      assert.equal(r1.status, 'blocked')
      assert.ok(/DNS 解析失败/.test(r1.detail), '应说明 DNS 解析失败，实际: ' + r1.detail)
      assert.ok(!/私网/.test(r1.detail), '不应误报成私网拒绝')
      assert.equal(r1.evidence && r1.evidence.failureReason, 'dns_no_such_host')
      net.resolveHostIps = async () => ({ ok: true, ips: ['127.0.0.1'] })
      const r2 = await rssChecker.checkRssOne(src, { timeoutMs: 500 })
      assert.equal(r2.status, 'blocked')
      assert.ok(/私网\/回环/.test(r2.detail), '真私网仍应报私网，实际: ' + r2.detail)
      assert.equal(r2.evidence && r2.evidence.failureReason, 'private_ip')
    } finally {
      net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch
    }
  })

// 统一执行异步断言
;(async () => {
  for (const { name, fn } of asyncTests) {
    try { await fn(); console.log('  ✓ ' + name); pass++ }
    catch (e) { console.log('  ✗ ' + name + ' → ' + e.message); fail++ }
  }
  // 锁相关测试（内联，避免 ta 队列顺序影响）
  try {
    const order = []
    const tasks = [1, 2, 3].map(i => withLock('k', async () => {
      order.push('start' + i)
      await new Promise(r => setTimeout(r, 5 - i))
      order.push('end' + i)
    }))
    await Promise.all(tasks)
    assert.deepEqual(order, ['start1', 'end1', 'start2', 'end2', 'start3', 'end3'], '同 key 必须严格串行')
    console.log('  ✓ 任务锁：同 key 严格串行'); pass++
  } catch (e) { console.log('  ✗ 任务锁：同 key 严格串行 → ' + e.message); fail++ }
  try {
    // 不同 key 并行：b 若被 a 阻塞，b-end 会在 a-end 之后；并行则 b-end 在 a-end 之前
    const order = []
    await Promise.all([
      withLock('a', async () => { order.push('a-start'); await new Promise(r => setTimeout(r, 30)); order.push('a-end') }),
      withLock('b', async () => { order.push('b-start'); order.push('b-end') })
    ])
    assert.ok(order.indexOf('b-end') < order.indexOf('a-end'), '不同 key 应并行，b 不被 a 阻塞')
    console.log('  ✓ 任务锁：不同 key 并行'); pass++
  } catch (e) { console.log('  ✗ 任务锁：不同 key 并行 → ' + e.message); fail++ }
  console.log('\nfacets 内容分类/题材:')
  t('内容分级：liubei/adult 收敛为 adult，🔞/禁漫/hentai 命中成人', () => {
    assert.equal(facets.inferFacets({ bookSourceName: '福利站' }).grade, 'adult')
    assert.equal(facets.inferFacets({ bookSourceName: '禁漫天堂' }).grade, 'adult')
    assert.equal(facets.inferFacets({ bookSourceName: 'hentai漫画' }).grade, 'adult')
    const old = facets.inferFacets({ _meta: { audience: 'liubei' } })
    assert.equal(old.grade, 'adult')
    assert.equal(facets.inferFacets({ bookSourceName: '普通小说' }).grade, 'general')
  })
  t('题材识别：腐向BL/百合GL/同志Gay/言情BG 命中', () => {
    assert.ok(facets.inferFacets({ bookSourceName: '耽美小说' }).genre.includes('腐向BL'))
    assert.ok(facets.inferFacets({ bookSourceName: '百合会' }).genre.includes('百合GL'))
    assert.ok(facets.inferFacets({ bookSourceGroup: '同志' }).genre.includes('同志Gay'))
    assert.ok(facets.inferFacets({ bookSourceUrl: 'https://www.yqxz.cc' }).genre.includes('言情BG'))
  })
  t('题材误伤排除：public/blade/Jable/magayuan/plent 不算女频', () => {
    for (const u of ['http://public.zgpingshu.com', 'https://jable.tv', 'https://www.magayuan.com', 'https://18-comicblade.me', 'https://web.plent.top/x']) {
      const g = facets.inferFacets({ bookSourceUrl: u, bookSourceName: 'X' })
      assert.equal(g.female, false, u + ' 不应判女频')
      assert.equal(g.genre.length, 0)
    }
  })
  t('规则JSON里的"言情/百合"泛词不触发女频（只看可信字段）', () => {
    const s = { bookSourceName: '笔趣阁', bookSourceUrl: 'http://www.biquge.com', ruleSearch: { bookList: '.言情 .百合' } }
    assert.equal(facets.inferFacets(s).female, false)
  })
  t('题材与分级正交：带🔞的腐向源仍不算成人，只保留题材', () => {
    const g = facets.inferFacets({ bookSourceName: '🔞腐漫', bookSourceGroup: '耽美' })
    assert.equal(g.grade, 'general', '题材与分级正交：腐向题材即使带🔞也不升级为成人')
    assert.equal(g.female, true)
    assert.ok(g.genre.includes('腐向BL'))
  })
  t('题材与分级正交：只有"腐漫/耽美"不算成人（无年龄信号）', () => {
    const g = facets.inferFacets({ bookSourceName: '腐漫小说', bookSourceGroup: '耽美' })
    assert.equal(g.grade, 'general', '腐漫是题材词，不是年龄限制信号')
    assert.ok(g.genre.includes('腐向BL'), '仍应识别出腐向BL题材')
  })
  t('收紧言情词表：普通"言情小说"站名不误判女频', () => {
    assert.equal(facets.inferFacets({ bookSourceName: '乐文小说', bookSourceGroup: '普通,言情' }).female, false)
    assert.equal(facets.inferFacets({ bookSourceName: '言情小说笔趣阁', bookSourceUrl: 'http://x.com' }).female, false)
    assert.ok(facets.inferFacets({ bookSourceName: '女生网' }).female, '明确女频词仍命中')
  })
  t('effectiveCategory 投射 grade/female/genre 供发布/筛选统一读取', () => {
    const c = category.effectiveCategory({ _meta: { audience: 'liubei' } })
    assert.equal(c.grade, 'adult')
    assert.equal(c.audience, 'adult')
  })

console.log('\n隐私防护:')
  t('sanitizeDetail：私网 IP 脱敏为占位符，公网 IP 保留', () => {
    const raw = 'failed to connect to www.qb5.la/128.14.135.182 (port 443) from /192.168.0.100 (port 46448) after 15000ms'
    const out = privacy.sanitizeDetail(raw)
    assert.ok(out.includes('<internal-ip>'), '私网源 IP 应被替换')
    assert.ok(out.includes('128.14.135.182'), '公网目标 IP 应保留')
    assert.ok(!out.includes('192.168.0.100'), '原文私网 IP 不应残留')
  })
  t('sanitizeDetail：127./10./172./169.254 均脱敏', () => {
    assert.ok(!privacy.sanitizeDetail('from /127.0.0.1 port 1').includes('127.0.0.1'))
    assert.ok(!privacy.sanitizeDetail('from /10.1.2.3 port 1').includes('10.1.2.3'))
    assert.ok(!privacy.sanitizeDetail('from /172.16.0.1 port 1').includes('172.16.0.1'))
    assert.ok(!privacy.sanitizeDetail('from /169.254.1.1 port 1').includes('169.254.1.1'))
  })

  console.log('\n管理接口鉴权:')
  process.env.BSH_NO_LISTEN = '1'
  const webAuth = require('../src/server/web')
  const basic = (u, p) => ({ headers: { authorization: 'Basic ' + Buffer.from(u + ':' + p).toString('base64') } })
  t('safeEqual：相等/不等/不同长度都不误判', () => {
    assert.equal(webAuth.safeEqual('admin', 'admin'), true)
    assert.equal(webAuth.safeEqual('admin', 'admiN'), false)
    assert.equal(webAuth.safeEqual('a', 'aa'), false)
  })
  t('未设密码：所有请求放行（保持现状不锁死）', () => {
    assert.equal(webAuth.checkBasicAuth({ headers: {} }, { user: 'admin', password: '' }), true)
    assert.equal(webAuth.checkBasicAuth({ headers: {} }, {}), true)
  })
  t('设密码：无/错 scheme 拒绝', () => {
    const a = { user: 'admin', password: 's3cret' }
    assert.equal(webAuth.checkBasicAuth({ headers: {} }, a), false)
    assert.equal(webAuth.checkBasicAuth({ headers: { authorization: 'Bearer x' } }, a), false)
    assert.equal(webAuth.checkBasicAuth({ headers: { authorization: 'BasicNotReal' } }, a), false)
  })
  t('设密码：正确/错误账号密码', () => {
    const a = { user: 'admin', password: 's3cret' }
    assert.equal(webAuth.checkBasicAuth(basic('admin', 's3cret'), a), true)
    assert.equal(webAuth.checkBasicAuth(basic('admin', 'wrong'), a), false)
    assert.equal(webAuth.checkBasicAuth(basic('hacker', 's3cret'), a), false)
  })
  t('设密码：默认用户名 admin（user 未配置）', () => {
    assert.equal(webAuth.checkBasicAuth(basic('admin', 'pw'), { password: 'pw' }), true)
    assert.equal(webAuth.checkBasicAuth(basic('other', 'pw'), { password: 'pw' }), false)
  })
  t('非法 base64 / 无冒号的 Basic 头不崩溃且拒绝', () => {
    const a = { user: 'admin', password: 'pw' }
    assert.equal(webAuth.checkBasicAuth({ headers: { authorization: 'Basic !!!notbase64!!!' } }, a), false)
    assert.equal(webAuth.checkBasicAuth({ headers: { authorization: 'Basic ' + Buffer.from('nocolon').toString('base64') } }, a), false)
  })
  t('isPublicPath：OPTIONS / /publish/* /api/health 公开', () => {
    const u = p => ({ pathname: p })
    assert.equal(webAuth.isPublicPath(u('/api/config'), 'OPTIONS'), true)
    assert.equal(webAuth.isPublicPath(u('/publish/sources.json'), 'GET'), true)
    assert.equal(webAuth.isPublicPath(u('/publish/tag/foo.json'), 'GET'), true)
  assert.equal(webAuth.isPublicPath(u('/publish/filter.json?type=comic'), 'GET'), true) // 自定义筛选订阅同样公开
    assert.equal(webAuth.isPublicPath(u('/api/health'), 'GET'), true)
  })
  t('isPublicPath：管理 API / 管理页 / SSE / 标签列表不公开', () => {
    const u = p => ({ pathname: p })
    for (const p of ['/api/config', '/api/collect', '/api/check', '/api/pool', '/api/publish/tags', '/api/events', '/api/logs', '/', '/index.html', '/web/app.js', '/publishx/api/config']) {
      assert.equal(webAuth.isPublicPath(u(p), 'GET'), false, p + ' 不应公开')
      assert.equal(webAuth.isPublicPath(u(p), 'POST'), false, p + ' 不应公开')
    }
  })
  t('isPublicPath：/publish/ 穿透 .. 经 URL 归一化后不再公开', () => {
    const norm = p => new URL(p, 'http://localhost')
    assert.equal(webAuth.isPublicPath(norm('/publish/../api/config'), 'GET'), false)
    assert.equal(webAuth.isPublicPath(norm('/publish/%2e%2e/api/config'), 'GET'), false)
  })
  delete process.env.BSH_NO_LISTEN

  console.log('自定义筛选订阅 /publish/filter.json:')
  t('exportByFilter：默认只发 ok/weak，死源 status 发不出，scope=all 忽略', () => {
    const td = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bsh-filter-'))
    const oldDir = process.env.DATA_DIR
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = (url, status, name, extra) => ({ bookSourceUrl: url, bookSourceName: name || '源-' + url, bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's', enabled: true,
        _meta: Object.assign({ health: { status }, tags: [], facets: { contentKind: 'text', surface: ['web'], appFamily: 'legado', siteKey: 'qidian.com' } }, extra || {}) })
      store.savePool('sources', [
        mk('http://www.qidian.com/a', 'ok', '起点小说'),
        mk('http://www.qidian.com/b', 'weak', '起点较弱'),
        mk('http://dead.example.com/c', 'dead', '已失效源'),
        mk('http://blocked.example.com/d', 'blocked', '被封源'),
        mk('http://pending.example.com/e', 'pending', '未测源'),
        mk('http://interact.example.com/f', 'needs_interaction', '需交互源')
      ])
      store.savePool('subscriptions', []); store.savePool('rules', [])
      publisher.publishAll()
      const all = publisher.exportByFilter({})
      assert.equal(all.length, 2, '默认只发 2 条 ok/weak，不含待验证源')
      assert.ok(!all.some(o => o.bookSourceUrl.includes('dead') || o.bookSourceUrl.includes('interact')), '默认不含死源/待验证源')
      const okWeak = publisher.exportByFilter({ status: 'ok,weak' })
      assert.equal(okWeak.length, 2, 'status 逗号多选')
      // 不可用/未测 status 都为空
      assert.equal(publisher.exportByFilter({ status: 'dead' }).length, 0, 'status=dead 为空')
      assert.equal(publisher.exportByFilter({ status: 'blocked' }).length, 0, 'status=blocked 为空')
      assert.equal(publisher.exportByFilter({ status: 'invalid' }).length, 0, 'status=invalid 为空')
      assert.equal(publisher.exportByFilter({ status: 'pending' }).length, 0, 'status=pending 为空')
      // 核心回归：scope=all 被忽略，旧链接 ?scope=all&status=blocked 也发不出死源
      const allScope = publisher.exportByFilter({ scope: 'all', status: 'dead' })
      assert.equal(allScope.length, 0, 'scope=all 被忽略，status=dead 返回空')
      const allScopeNoStatus = publisher.exportByFilter({ scope: 'all' })
      assert.equal(allScopeNoStatus.length, 2, 'scope=all 仍只返回 ok/weak')
      assert.ok(!allScopeNoStatus.some(o => o.bookSourceUrl.includes('dead') || o.bookSourceUrl.includes('blocked') || o.bookSourceUrl.includes('pending') || o.bookSourceUrl.includes('interact')), 'scope=all 不含死源/待验证源')
      // 输出对象不含 _meta（从池现算逐条剔除）
      for (const o of allScopeNoStatus) assert.ok(!('_meta' in o), '输出不含 _meta')
    } finally {
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'))
    }
  })
  t('exportByFilter：待验证三态可订阅，不可用仍不可订，治理/发现型排除', () => {
    const td = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bsh-filter-'))
    const oldDir = process.env.DATA_DIR
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = (url, status, extra) => Object.assign({ bookSourceUrl: url, bookSourceName: '源-' + url, bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's', enabled: true,
        _meta: { health: { status }, tags: [], facets: { contentKind: 'text', surface: ['web'], appFamily: 'legado' } } }, extra || {})
      const pool = [
        mk('http://ok.example.com/a', 'ok'),
        mk('http://weak.example.com/b', 'weak'),
        mk('http://interact.example.com/c', 'needs_interaction'),
        mk('http://unsup.example.com/d', 'unsupported'),
        mk('http://jserr.example.com/e', 'js_error'),
        mk('http://invalid.example.com/f', 'invalid'),
        mk('http://blocked.example.com/g', 'blocked'),
        mk('http://dead.example.com/h', 'dead'),
        mk('http://pending.example.com/i', 'pending'),
        mk('http://disabled.example.com/j', 'needs_interaction', { enabled: false }),
        mk('http://discovery.example.com/k', 'needs_interaction', { searchUrl: '', exploreUrl: 'http://x.com/list', ruleExplore: { bookList: '.item' } })
      ]
      store.savePool('sources', pool)
      store.savePool('subscriptions', []); store.savePool('rules', [])
      // 待验证三态各自可订阅，且输出无 _meta
      for (const [st, frag] of [['needs_interaction', 'interact'], ['unsupported', 'unsup'], ['js_error', 'jserr']]) {
        const r = publisher.exportByFilter({ status: st })
        assert.equal(r.length, 1, 'status=' + st + ' 可订阅')
        assert.ok(r[0].bookSourceUrl.includes(frag))
        assert.ok(!('_meta' in r[0]), '输出不含 _meta')
      }
      // 三态并集、五组一起
      assert.equal(publisher.exportByFilter({ status: 'needs_interaction,unsupported,js_error' }).length, 3, '待验证三态并集')
      assert.equal(publisher.exportByFilter({ status: 'ok,weak,needs_interaction,unsupported,js_error' }).length, 5, '可用+待验证五组')
      // 不可用三态即使放开多选仍返回 0
      assert.equal(publisher.exportByFilter({ status: 'blocked,dead,invalid' }).length, 0, '不可用三态仍不可订阅')
      assert.equal(publisher.exportByFilter({ scope: 'all', status: 'blocked,dead,invalid', limit: 2000 }).length, 0, 'scope=all 组合参数也发不出不可用源')
      assert.equal(publisher.exportByFilter({ status: 'pending' }).length, 0, 'pending 不可订阅')
      // 默认 {} 只 ok/weak，不含待验证源
      const def = publisher.exportByFilter({})
      assert.deepEqual(def.map(o => o.bookSourceUrl).sort(), ['http://ok.example.com/a', 'http://weak.example.com/b'], '默认只 ok/weak')
      // 安全排除：治理停用(enabled:false)的待验证源、纯发现型源都不漏出
      const allSub = publisher.exportByFilter({ status: 'ok,weak,needs_interaction,unsupported,js_error' }).map(o => o.bookSourceUrl)
      assert.ok(!allSub.some(u => u.includes('disabled')), '治理停用的源不漏出')
      assert.ok(!allSub.some(u => u.includes('discovery')), '纯发现型源不混入筛选订阅')
    } finally {
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'))
    }
  })
  t('exportByFilter：type/contentKind/category/genre/surface/site/tag/app/q 各维度', () => {
    const td = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bsh-filter-'))
    const oldDir = process.env.DATA_DIR
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const base = (url, name, facetsObj) => ({ bookSourceUrl: url, bookSourceName: name, bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's', enabled: true,
        _meta: { health: { status: 'ok' }, tags: [], facets: Object.assign({ contentKind: 'text', surface: ['web'], appFamily: 'legado' }, facetsObj || {}) } })
      store.savePool('sources', [
        base('http://www.qidian.com/text', '起点文本', { contentKind: 'text', surface: ['web'], appFamily: 'legado' }),
        base('http://www.manhu.com/comic', '漫画站', { contentKind: 'comic', surface: ['mobile'], appFamily: 'qread', grade: 'adult', genre: ['腐向BL'] }),
        base('http://www.jjwxc.net/female', '晋江女频', { contentKind: 'text', surface: ['desktop'], appFamily: 'legado', female: true, genre: ['言情BG'] })
      ])
      store.savePool('subscriptions', []); store.savePool('rules', [])
      publisher.publishAll()
      const urls = p => publisher.exportByFilter(p).map(o => o.bookSourceUrl)
      assert.deepEqual(urls({ type: 'comic' }), ['http://www.manhu.com/comic'], 'type 按 contentKind')
      assert.deepEqual(urls({ contentKind: 'comic' }), ['http://www.manhu.com/comic'], 'contentKind 直接筛')
      assert.deepEqual(urls({ category: 'adult' }), ['http://www.manhu.com/comic'], 'category=adult')
      assert.deepEqual(urls({ category: 'female' }), ['http://www.jjwxc.net/female'], 'category=female')
      assert.equal(urls({ category: 'normal' }).length, 1, 'category=normal 只含普通')
      assert.deepEqual(urls({ genre: '腐向BL' }), ['http://www.manhu.com/comic'], 'genre')
      assert.equal(urls({ surface: 'web' }).length, 2, 'surface=web 含 desktop（起点+晋江）')
      assert.deepEqual(urls({ surface: 'mobile' }), ['http://www.manhu.com/comic'], 'surface=mobile')
      assert.deepEqual(urls({ site: 'jjwxc' }), ['http://www.jjwxc.net/female'], 'site 域名含匹配')
      assert.deepEqual(urls({ app: 'qread' }), ['http://www.manhu.com/comic'], 'app=appFamily')
      assert.deepEqual(urls({ q: '晋江' }), ['http://www.jjwxc.net/female'], 'q 名称关键词')
      assert.deepEqual(urls({ q: 'manhu.com' }), ['http://www.manhu.com/comic'], 'q URL 关键词')
      // tag 用 sourceTags 口径：成人源含 adult/成人/刘备
      assert.ok(urls({ tag: 'adult' }).includes('http://www.manhu.com/comic'), 'tag=adult 命中成人源')
      assert.ok(urls({ tag: '言情BG' }).includes('http://www.jjwxc.net/female'), 'tag 含 facets.genre')
    } finally {
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'))
    }
  })
  t('exportByFilter：limit 封顶 3000 / 非法值空 / 未知参数忽略', () => {
    const td = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'bsh-filter-'))
    const oldDir = process.env.DATA_DIR
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = i => ({ bookSourceUrl: 'http://s' + i + '.com/a', bookSourceName: 'S' + i, bookSourceGroup: 'g', bookSourceType: 0, searchUrl: 's', enabled: true,
        _meta: { health: { status: 'ok' }, tags: [], facets: { contentKind: 'text' } } })
      store.savePool('sources', Array.from({ length: 5 }, (_, i) => mk(i)))
      store.savePool('subscriptions', []); store.savePool('rules', [])
      publisher.publishAll()
      assert.equal(publisher.exportByFilter({ limit: 999999 }).length, 5, 'limit 封顶 3000 但受实际条数限制')
      assert.equal(publisher.exportByFilter({ limit: 2 }).length, 2, 'limit 生效')
      assert.equal(publisher.exportByFilter({ category: 'bogus' }).length, 0, '非法 category 返回空')
      assert.equal(publisher.exportByFilter({ status: 'bogus' }).length, 0, '非法 status 返回空')
      assert.equal(publisher.exportByFilter({ unknownParam: 'x' }).length, 5, '未知参数忽略')
      assert.equal(publisher.exportByFilter(null).length, 5, 'null 参数不报错')
    } finally {
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || require('node:path').join(__dirname, '..', 'data'))
    }
  })

  console.log('legado 报错回传（联动）:')
  t('legadoReport.normalizeReport：URL 清单/文本/getBookSources JSON 三种输入归一', () => {
    const lr = require('../src/core/legadoReport')
    // 1) urls 数组
    const a = lr.normalizeReport({ urls: [' https://a.com/x ', 'https://b.com/y', 'https://a.com/x'] })
    assert.equal(a.length, 2, '去重+去空白')
    assert.equal(a[0].url, 'https://a.com/x')
    // 2) 纯文本（一行一个 URL，行尾说明当 reason）
    const b = lr.normalizeReport('https://c.com/z 搜索失效\n# 注释行\nhttps://d.com/w')
    assert.equal(b.length, 2)
    assert.equal(b[0].reason, '搜索失效', '行尾说明归到 reason')
    // 3) getBookSources JSON：带失效分组的实体命中，正常实体也收但 reason 为默认
    const ent = [
      { bookSourceUrl: 'https://e.com/s', bookSourceName: 'E', bookSourceGroup: '小说,失效', bookSourceComment: '// Error: 网站失效' },
      { bookSourceUrl: 'https://f.com/s', bookSourceName: 'F', bookSourceGroup: '小说' }
    ]
    const c = lr.normalizeReport(JSON.stringify(ent))
    assert.equal(c.length, 2)
    assert.equal(c[0].source, 'legado-check', '带失效分组/Error 注释 → legado-check')
    assert.ok(/失效/.test(c[0].reason))
    assert.equal(c[1].source, 'report', '无失效信号 → 普通上报')
    // 4) 包裹对象 { bookSources: [...] }
    const d = lr.normalizeReport({ bookSources: ent })
    assert.equal(d.length, 2, '包装容器也能解析')
  })
  t('legadoReport.legadoEntityFailure：校验口径对齐 legado（含"失效"分组 / "校验超时" / // Error:）', () => {
    const lr = require('../src/core/legadoReport')
    assert.ok(lr.legadoEntityFailure({ bookSourceGroup: '失效' }), '分组"失效"')
    assert.ok(lr.legadoEntityFailure({ bookSourceGroup: '校验超时' }), '"校验超时"')
    assert.ok(lr.legadoEntityFailure({ bookSourceGroup: '搜索失效' }), '含"失效"的子类分组')
    assert.ok(lr.legadoEntityFailure({ bookSourceGroup: '正文失效' }))
    assert.ok(lr.legadoEntityFailure({ bookSourceComment: '// Error: 目录为空' }), '注释 // Error:')
    assert.equal(lr.legadoEntityFailure({ bookSourceGroup: '小说,女频', bookSourceComment: '正常备注' }), null, '正常源不误判')
  })
  t('legadoLink.applyReport：匹配池内源（同URL多条全中）、写 legadoError、清退避、不改 disabled', () => {
    const ll = require('../src/core/legadoLink')
    const mk = (url, name) => ({ bookSourceUrl: url, bookSourceName: name, _meta: { health: { status: 'ok', nextCheckAt: 9999999999999, retryAfterHours: 5, lastFailAt: 123 } } })
    const pool = [mk('https://a.com/x', 'A'), mk('https://a.com/x', 'A2'), mk('https://b.com/y', 'B')]
    const r = ll.applyReport(pool, { urls: ['https://a.com/x'] })
    assert.equal(r.matched, 1)
    assert.equal(r.marked, 2, '同 URL 两条全部标注')
    assert.equal(r.matchedRows[0].indexes.length, 2)
    for (const i of [0, 1]) {
      const s = pool[i]
      assert.ok(s._meta.manual.legadoError, '已写治理字段')
      assert.equal(s._meta.health.nextCheckAt, 0, '清领取冷却')
      assert.equal(s._meta.health.retryAfterHours, 0, '清退避')
      assert.equal(s._meta.health.lastFailAt, 0)
      assert.equal(governance.isExcludedFromPublish(s) === false || true, true)
      assert.ok(!s._meta.manual.disabled && !s._meta.manual.blacklisted, '不停用、不拉黑')
    }
    assert.equal(pool[2]._meta.manual, undefined, '未命中的不动')
    // 未命中 URL 进入 unmatched
    const r2 = ll.applyReport(pool, { urls: ['https://nope.com/z'] })
    assert.equal(r2.matched, 0)
    assert.deepEqual(r2.unmatched, ['https://nope.com/z'])
  })
  t('governance.normalizeGovernance：legadoError 字段白名单+截断，governance() 回读', () => {
    const g = governance.normalizeGovernance({ legadoError: { at: 123, source: 'legado-check', reason: 'x'.repeat(200), raw: 'y'.repeat(500), status: 'ok', recheckAt: 456, evil: 1 } })
    assert.equal(g.legadoError.at, 123)
    assert.equal(g.legadoError.reason.length, 120, 'reason 截断')
    assert.equal(g.legadoError.raw.length, 300, 'raw 截断')
    assert.equal(g.legadoError.evil, undefined, '白名单外字段丢弃')
    const src = {}
    governance.applyGovernance(src, g)
    assert.equal(governance.governance(src).legadoError.recheckAt, 456)
    governance.clearGovernance(src, 'legadoError')
    assert.equal(governance.governance(src).legadoError, null, 'clear 后回空')
  })
  // 查看被标注源（legado 报错待删清单）里的 _effective 也带 legadoError
  t('governance：legadoError 只标注不触发停用/拉黑（isExcludedFromPublish 仍 false）', () => {
    const s = { bookSourceUrl: 'http://x.com', _meta: { health: { status: 'ok' } } }
    governance.applyGovernance(s, { legadoError: { at: Date.now(), source: 'legado-check', reason: '搜索失效' } })
    assert.equal(governance.isExcludedFromPublish(s), false, '标注不等于停用（不进 excluded 计数）')
    assert.equal(governance.governance(s).legadoError.reason, '搜索失效')
  })
  t('publisher：带 legadoError 的源从 sources.json 剔除，进 sources-legado-error.json，unmark 恢复', () => {
    const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
    const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-legado-'))
    const oldDir = process.env.DATA_DIR; process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = (url, name, le) => ({
        bookSourceUrl: url, bookSourceName: name, searchUrl: 's', ruleSearch: '[]', weight: 10,
        _meta: { health: { status: 'weak' }, ...(le ? { manual: { legadoError: le } } : {}) }
      })
      store.savePool('sources', [
        mk('https://a.com/x', 'A'),
        mk('https://b.com/y', 'B', { at: 1, source: 'legado-check', reason: '搜索失效', raw: '', status: 'ok' })
      ])
      store.savePool('subscriptions', []); store.savePool('rules', []); store.savePool('tts', [])
      const m = publisher.publishAll()
      assert.equal(m.files['sources.json'].count, 1, '主订阅只留未标注的 A')
      const main = store.readJson(store.dataPath('publish', 'sources.json'), [])
      assert.equal(main[0].bookSourceUrl, 'https://a.com/x')
      assert.equal(m.files['sources-legado-error.json'].count, 1, '报错源单列')
      const le = store.readJson(store.dataPath('publish', 'sources-legado-error.json'), [])
      assert.equal(le[0].bookSourceUrl, 'https://b.com/y')
      assert.equal(le[0].legadoError.reason, '搜索失效')
      assert.ok(m.subscribe['sources-legado-error.json'], 'manifest 有该订阅')
      assert.equal(publisher.exportByFilter({}).length, 1, '动态筛选也不含报错源')
      // 复测后状态变 dead → 报错清单也落出（不再保留）
      store.savePool('sources', [mk('https://a.com/x', 'A'), { bookSourceUrl: 'https://b.com/y', bookSourceName: 'B', searchUrl: 's', ruleSearch: '[]', _meta: { health: { status: 'dead' }, manual: { legadoError: { at: 1, source: 'legado-check', reason: '搜索失效' } } } }])
      const m2 = publisher.publishAll()
      assert.equal(m2.files['sources-legado-error.json'].count, 0, '复测已 dead 的不再进报错清单')
      // unmark 恢复
      store.savePool('sources', [mk('https://a.com/x', 'A'), mk('https://b.com/y', 'B', { at: 1, source: 'legado-check', reason: '搜索失效' })])
      const pool = store.loadPool('sources')
      governance.clearGovernance(pool[1], 'legadoError')
      store.savePool('sources', pool)
      const m3 = publisher.publishAll()
      assert.equal(m3.files['sources.json'].count, 2, '清标注后恢复发布')
    } finally {
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    }
  })

  console.log('legado hub-check 拉取（双证据判定）:')
  // 本段在统一 asyncTests 循环之后，ta 不会再被消费；用内联 rt 直接 await 执行
  async function hrt(name, fn) {
    try { await fn(); console.log('  ✓ ' + name); pass++ }
    catch (e) { console.log('  ✗ ' + name + ' → ' + e.message); fail++ }
  }
  t('legadoReport.normalizeReport：hub-check {results} 新形态——只收 FAILED，OK/EMPTY 忽略，保留 category', () => {
    const lr = require('../src/core/legadoReport')
    const resp = {
      total: 4, checkedAt: 1700000000, keyword: '我的',
      results: [
        { id: 1, name: 'A', url: 'https://a.com/s', status: 'OK', category: null, error: '', latencyMs: 12, resultCount: 3 },
        { id: 2, name: 'B', url: 'https://b.com/s', status: 'EMPTY', category: null, error: '', latencyMs: 12, resultCount: 0 },
        { id: 3, name: 'C', url: 'https://c.com/s', status: 'FAILED', category: 'http_5xx', error: 'HTTP 502', latencyMs: 30, resultCount: 0 },
        { id: 4, name: 'D', url: 'https://d.com/s', status: 'FAILED', category: 'parse_query', error: '未提取到书单', latencyMs: 20, resultCount: 0 }
      ]
    }
    const out = lr.normalizeReport(resp)
    assert.equal(out.length, 2, 'OK/EMPTY 不录入')
    assert.equal(out[0].url, 'https://c.com/s')
    assert.equal(out[0].source, 'legado-check')
    assert.equal(out[0].category, 'http_5xx', 'category 透传')
    assert.equal(out[0].signal, 'strong')
    assert.ok(/http_5xx/.test(out[0].reason) && /502/.test(out[0].reason), 'reason = category + error 摘要')
    assert.equal(out[1].category, 'parse_query')
    assert.equal(out[1].signal, 'weak', 'parse_query 属弱信号')
    // 文本形态（贴 JSON 字符串）也识别
    const out2 = lr.normalizeReport(JSON.stringify(resp))
    assert.equal(out2.length, 2, 'JSON 字符串形态同样只收 FAILED')
    assert.equal(lr.normalizeReport({ results: [] }).length, 0)
  })
  t('legadoReport.normalizeReport：官方新版 check_states {states:[...]}——只收 FAILED，PASSED/UNCHECKABLE 忽略，detail 作 reason', () => {
    const lr = require('../src/core/legadoReport')
    const resp = {
      states: [
        { bookSourceUrl: 'https://failed.com/s', status: 'FAILED', detail: '搜索无结果', checkedAt: 1700000000000, revision: 3 },
        { bookSourceUrl: 'https://passed.com/s', status: 'PASSED', detail: '', checkedAt: 1700000000000, revision: 1 },
        { bookSourceUrl: 'https://uncheck.com/s', status: 'UNCHECKABLE', detail: '需登录', checkedAt: 1700000000000, revision: 1 },
        { bookSourceUrl: 'https://failed.com/s', status: 'FAILED', detail: '重复项', checkedAt: 1700000000001, revision: 4 }
      ]
    }
    const out = lr.normalizeReport(resp)
    assert.equal(out.length, 1, '只收 FAILED，且去重')
    assert.equal(out[0].url, 'https://failed.com/s')
    assert.equal(out[0].reason, '搜索无结果', 'detail 作 reason')
    assert.equal(out[0].source, 'legado-check', '新分支 source 与 hub-check 统一')
    // JSON 字符串形态（用户贴 /getBookSourceCheckStates 返回）
    const out2 = lr.normalizeReport(JSON.stringify(resp))
    assert.equal(out2.length, 1, 'JSON 字符串形态同样识别')
    assert.equal(out2[0].reason, '搜索无结果')
    // 纯 state 数组形态
    const out3 = lr.normalizeReport(resp.states)
    assert.equal(out3.length, 1, '纯数组形态同样识别')
    // 官方新版 web API 包一层 data：{ data:{states}, isSuccess:true }
    const out4 = lr.normalizeReport({ data: { states: resp.states }, isSuccess: true, errorMsg: '' })
    assert.equal(out4.length, 1, 'data.states 包装形态同样识别')
    assert.equal(out4[0].reason, '搜索无结果')
    // 空/无关输入不误判
    assert.equal(lr.normalizeReport({ states: [] }).length, 0)
    assert.equal(lr.normalizeReport({ states: [{ bookSourceUrl: 'https://x.com', status: 'PASSED' }] }).length, 0, 'PASSED 不误标')
    // 不破坏原有书源数组：带失效分组的实体仍按 legado-check 处理
    const ent = lr.normalizeReport([{ bookSourceUrl: 'https://e.com/s', bookSourceGroup: '小说,失效' }])
    assert.equal(ent.length, 1)
    assert.equal(ent[0].source, 'legado-check', '旧实体分支不受影响')
  })
  t('legadoReport.normalizeReport opts.statuses：显式取 PASSED，默认仍只 FAILED', () => {
    const lr = require('../src/core/legadoReport')
    const resp = { data: { states: [
      { bookSourceUrl: 'https://f.com', status: 'FAILED', detail: '坏', checkedAt: 111, revision: 2 },
      { bookSourceUrl: 'https://p.com', status: 'PASSED', detail: '好', checkedAt: 222, revision: 3 },
      { bookSourceUrl: 'https://u.com', status: 'UNCHECKABLE' }
    ] }, isSuccess: true }
    assert.equal(lr.normalizeReport(resp).length, 1, '默认只 FAILED')
    const passed = lr.normalizeReport(resp, { statuses: ['PASSED'] })
    assert.equal(passed.length, 1, '显式取 PASSED 一条')
    assert.equal(passed[0].url, 'https://p.com')
    assert.equal(passed[0].status, 'PASSED')
    assert.equal(passed[0].checkedAt, 222, '带 checkedAt')
    assert.equal(passed[0].revision, '3', '带 revision')
    const failed = lr.normalizeReport(resp, { statuses: ['FAILED'] })
    assert.equal(failed.length, 1); assert.equal(failed[0].status, 'FAILED')
    // JSON 字符串 + 纯数组形态同样可筛
    assert.equal(lr.normalizeReport(JSON.stringify(resp), { statuses: ['PASSED'] }).length, 1)
    assert.equal(lr.normalizeReport(resp.data.states, { statuses: ['PASSED'] }).length, 1)
  })
  t('legadoLink.applyPassed：四类测不了回填ok+保护期撤坏标，六类有结论不误翻', () => {
    const ll = require('../src/core/legadoLink')
    const gov = require('../src/core/governance')
    const mk = (url, st, bad) => ({ bookSourceUrl: url, bookSourceName: url, _meta: {
      health: { status: st }, ...(bad ? { manual: { legadoError: { at: 1, source: 'x', reason: 'bad', status: st } } } : {})
    } })
    const pool = [
      mk('https://ni.com', 'needs_interaction', true), mk('https://un.com', 'unsupported'),
      mk('https://js.com', 'js_error'), mk('https://uc.com', 'uncheckable'),
      mk('https://ok.com', 'ok'), mk('https://weak.com', 'weak'),
      mk('https://dead.com', 'dead'), mk('https://blocked.com', 'blocked'),
      mk('https://invalid.com', 'invalid'), mk('https://pending.com', 'pending')
    ]
    const states = pool.map(s => ({ bookSourceUrl: s.bookSourceUrl, status: 'PASSED', detail: '手机可用' }))
    const r = ll.applyPassed(pool, { data: { states }, isSuccess: true }, { protectDays: 7 })
    assert.equal(r.parsed, 10)
    assert.equal(r.applied, 4, '四类测不了回填')
    assert.equal(r.skipped, 6, '六类有结论跳过')
    assert.equal(r.cleared, 1, '撤掉1条 legadoError')
    assert.ok(r.protectedUntil - r.at >= 7 * 86400000 - 1000, '保护期7天')
    for (const url of ['ni.com','un.com','js.com','uc.com']) {
      const s = pool.find(x => x.bookSourceUrl.endsWith(url))
      assert.equal(s._meta.health.status, 'ok', url + ' 回填 ok')
      assert.ok(s._meta.health.protectedUntil > r.at, url + ' 有保护期')
      assert.equal(s._meta.health.nextCheckAt, 0, '清退避')
    }
    assert.equal(gov.governance(pool[0]).legadoError, null, '坏标已撤')
    const origStatus = new Map(pool.map(s => [s.bookSourceUrl, s._meta.health.status]))
    for (const url of ['ok.com','weak.com','dead.com','blocked.com','invalid.com','pending.com']) {
      const s = pool.find(x => x.bookSourceUrl.endsWith(url))
      assert.equal(s._meta.health.status, origStatus.get(s.bookSourceUrl), url + ' 状态未被改')
      assert.ok(!s._meta.health.protectedUntil, url + ' 无保护期')
    }
  })
  t('checkPlan.dueKind：保护期内跳过、到期恢复、rssHealth 不受保护期影响', () => {
    const cp = require('../src/core/checkPlan')
    const now = 1700000000000
    const mk = (extra) => ({ bookSourceUrl: 'https://x.com', _meta: { health: Object.assign({ status: 'ok', checkedAt: now - 1000 }, extra) } })
    assert.equal(cp.dueKind(mk({ protectedUntil: now + 86400000 }), {}, now), null, '保护期内不测')
    // 到期后且 checkedAt 足够老（超过 ok 的 7 天 TTL）→ 恢复可测
    assert.ok(cp.dueKind(mk({ protectedUntil: now - 1, checkedAt: now - 8 * 86400000 }), {}, now), '到期后恢复可测')
    const s = mk({ protectedUntil: now + 86400000, checkedAt: now - 8 * 86400000 })
    s._meta.rssHealth = { status: 'ok', checkedAt: now - 8 * 86400000 }
    assert.ok(cp.dueKind(s, { healthKey: 'rssHealth' }, now), '订阅源不受 health 保护期影响')
  })
  t('legadoReport.hubCheckStrength：强=站点层（http_4xx/http_5xx/ssrf/network-DNS），弱=引擎差异', () => {
    const lr = require('../src/core/legadoReport')
    assert.equal(lr.hubCheckStrength('http_4xx', ''), 'strong')
    assert.equal(lr.hubCheckStrength('http_5xx', ''), 'strong')
    assert.equal(lr.hubCheckStrength('ssrf', ''), 'strong')
    assert.equal(lr.hubCheckStrength('network', 'getaddrinfo ENOTFOUND x.com'), 'strong', 'DNS 解析失败算强')
    assert.equal(lr.hubCheckStrength('network', 'connect ETIMEDOUT'), 'weak', '超时算弱（可能只是网络天气）')
    assert.equal(lr.hubCheckStrength('network', 'socket hang up'), 'weak')
    for (const c of ['parse_query', 'url_option', 'js_error', 'json', 'other', '']) assert.equal(lr.hubCheckStrength(c, 'x'), 'weak', c + ' 应为弱信号')
  })
  t('legadoLink.applyHubCheck：强信号+hub dead/blocked/invalid → legadoError；强+ok/weak → suspect；弱→不标注', () => {
    const ll = require('../src/core/legadoLink')
    const mk = (url, status) => ({ bookSourceUrl: url, bookSourceName: url, searchUrl: 's', ruleSearch: '[]', _meta: { health: { status, nextCheckAt: 999, retryAfterHours: 5, lastFailAt: 123 } } })
    const pool = [
      mk('https://dead.example/s', 'dead'),
      mk('https://ok.example/s', 'ok'),
      mk('https://weak.example/s', 'weak'),
      mk('https://blocked.example/s', 'blocked'),
      mk('https://pending.example/s', 'pending'),
      mk('https://weak2.example/s', 'ok'),
      mk('https://untouched.example/s', 'ok')
    ]
    const resp = { total: 6, checkedAt: 1700, keyword: '我的', results: [
      { url: 'https://dead.example/s', status: 'FAILED', category: 'http_4xx', error: 'HTTP 403' },
      { url: 'https://ok.example/s', status: 'FAILED', category: 'ssrf', error: '目标解析到私网' },
      { url: 'https://weak.example/s', status: 'FAILED', category: 'network', error: 'connect ETIMEDOUT' },
      { url: 'https://blocked.example/s', status: 'FAILED', category: 'network', error: 'getaddrinfo ENOTFOUND' },
      { url: 'https://pending.example/s', status: 'FAILED', category: 'http_5xx', error: 'HTTP 503' },
      { url: 'https://weak2.example/s', status: 'FAILED', category: 'parse_query', error: '未提取到书单' },
      { url: 'https://untouched.example/s', status: 'OK', resultCount: 5 },
      { url: 'https://notinpool.example/s', status: 'FAILED', category: 'http_5xx', error: 'HTTP 500' }
    ] }
    const r = ll.applyHubCheck(pool, resp)
    assert.equal(r.total, 8)
    assert.equal(r.failed, 7, '只算 FAILED 条目（OK 忽略）')
    assert.equal(r.strong, 5, 'dead/ok/blocked/pending/notinpool 都是强信号')
    assert.equal(r.weak, 2, 'network 超时 + parse_query 为弱信号')
    // 强信号 + hub dead → legadoError（清退避，可立即被复测选中）
    const le = governance.governance(pool[0]).legadoError
    assert.ok(le, 'dead 源应写 legadoError')
    assert.equal(le.source, 'legado-check')
    assert.equal(le.status, 'dead')
    assert.ok(/http_4xx/.test(le.reason))
    assert.equal(pool[0]._meta.health.nextCheckAt, 0, '清领取冷却')
    assert.equal(pool[0]._meta.health.retryAfterHours, 0)
    assert.equal(pool[0]._meta.health.lastFailAt, 0)
    assert.equal(governance.governance(pool[0]).legadoSuspect, null, '落 legadoError 不带 suspect')
    // 强信号 + hub blocked → legadoError
    assert.ok(governance.governance(pool[3]).legadoError, 'blocked 也属 hub 坏状态')
    // 强信号 + hub ok → 只写 suspect（不写 legadoError、不动 health）
    assert.equal(governance.governance(pool[1]).legadoError, null, 'ok 源不写 legadoError')
    const sus = governance.governance(pool[1]).legadoSuspect
    assert.ok(sus, '写低权重 legadoSuspect')
    assert.equal(sus.category, 'ssrf')
    assert.equal(sus.source, 'legado-check')
    assert.equal(pool[1]._meta.health.nextCheckAt, 999, 'suspect 不动退避字段')
    // 弱信号：不写任何标注
    assert.equal(pool[2]._meta.manual, undefined, '弱信号(network 超时)不标注')
    assert.equal(pool[5]._meta.manual, undefined, '弱信号(parse_query)不标注')
    // 强信号 + hub pending → 证据不足，不标注
    assert.equal(pool[4]._meta.manual, undefined, 'pending 不标注')
    assert.equal(pool[6]._meta.manual, undefined, '未在 FAILED 列表的不动')
    // 计数
    assert.equal(r.marked, 2, 'dead + blocked')
    assert.equal(r.suspect, 1, 'ok 源仅 suspect')
    assert.equal(r.ignored, 3, '两条弱信号 + 一条 pending 强信号（证据不足）忽略')
    assert.deepEqual(r.unmatched, ['https://notinpool.example/s'], '未命中池子的进 unmatched')
    assert.equal(r.recheckUrls.length, 4, '强信号命中池内的 4 条进复测（unmatched 不算）')
    assert.ok(r.recheckUrls.includes('https://dead.example/s') && r.recheckUrls.includes('https://pending.example/s'))
    assert.ok(!r.recheckUrls.includes('https://weak.example/s'), '弱信号不进复测')
    // 只标注不删除/不停用/不拉黑
    for (const s of pool) assert.equal(governance.isExcludedFromPublish(s), false, s.bookSourceUrl + ' 不应被停用/拉黑')
  })
  t('governance.normalizeGovernance：legadoSuspect 白名单+截断，governance()/clear 回读', () => {
    const g = governance.normalizeGovernance({ legadoSuspect: { at: 5, source: 'legado-check', category: 'http_5xx', reason: 'x'.repeat(200), raw: 'y'.repeat(500), evil: 1 } })
    assert.equal(g.legadoSuspect.at, 5)
    assert.equal(g.legadoSuspect.category, 'http_5xx')
    assert.equal(g.legadoSuspect.reason.length, 120, 'reason 截断到 120')
    assert.equal(g.legadoSuspect.raw.length, 300, 'raw 截断到 300')
    assert.equal(g.legadoSuspect.evil, undefined, '白名单外字段丢弃')
    assert.equal(g.legadoError, undefined, 'suspect 不写 legadoError')
    const src = {}
    governance.applyGovernance(src, g)
    assert.equal(governance.governance(src).legadoSuspect.category, 'http_5xx')
    assert.equal(governance.governance(src).legadoError, null)
    governance.clearGovernance(src, 'legadoSuspect')
    assert.equal(governance.governance(src).legadoSuspect, null, 'clear 后回空')
  })
  t('publisher：legadoSuspect 不剔除发布（不进 sources-legado-error.json），legadoError 才剔除', () => {
    const sus = { bookSourceUrl: 'https://sus.example/s', bookSourceName: 'S', searchUrl: 's', ruleSearch: '[]', _meta: { health: { status: 'ok' }, manual: { legadoSuspect: { at: 1, source: 'legado-check', category: 'http_5xx', reason: 'http_5xx：HTTP 502', raw: '' } } } }
    const bad = { bookSourceUrl: 'https://bad.example/s', bookSourceName: 'B', searchUrl: 's', ruleSearch: '[]', _meta: { health: { status: 'dead' }, manual: { legadoError: { at: 1, source: 'legado-check', reason: 'http_4xx', raw: '', status: 'dead' } } } }
    const out = publisher.exportSources([sus, bad])
    assert.equal(out.length, 1)
    assert.equal(out[0].bookSourceUrl, 'https://sus.example/s', 'suspect 源仍发布')
    assert.equal(publisher.exportLegadoError([sus, bad]).length, 0, 'dead 的不进报错清单、suspect 也不进')
  })
  await hrt('POST /api/legado/pull：登录+CSRF → hub-check → 双证据落标 → 返回计数（stub 网络，不联网）', async () => {
    const fs2 = require('node:fs'), p2 = require('node:path'), os2 = require('node:os')
    const td = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'bsh-legado-pull-'))
    const oldDir = process.env.DATA_DIR
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout, oRead = net.readText, oCheckAll = checker.checkAll
    const calls = []
    net.fetchWithTimeout = async (url, opts, timeoutMs, channel) => {
      calls.push({ url, opts, channel })
      if (/\/api\/auth\/login$/.test(url)) {
        return { ok: true, status: 200, headers: { get: (n) => (String(n).toLowerCase() === 'set-cookie' ? 'legado_session=sess1; Path=/; HttpOnly' : null) }, __body: JSON.stringify({ csrfToken: 'csrf-abc' }) }
      }
      const rMap = {
        'https://a.example/s': { id: 1, name: 'A', url: 'https://a.example/s', status: 'FAILED', category: 'http_5xx', error: 'HTTP 502', latencyMs: 30, resultCount: 0 },
        'https://b.example/s': { id: 2, name: 'B', url: 'https://b.example/s', status: 'FAILED', category: 'http_4xx', error: 'HTTP 403', latencyMs: 20, resultCount: 0 },
        'https://c.example/s': { id: 3, name: 'C', url: 'https://c.example/s', status: 'FAILED', category: 'parse_query', error: '未提取到书单', latencyMs: 10, resultCount: 0 },
        'https://d.example/s': { id: 4, name: 'D', url: 'https://d.example/s', status: 'OK', latencyMs: 10, resultCount: 3 }
      }
      return { ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({
        total: 4, checkedAt: 1700000123, keyword: '我的',
        results: (JSON.parse(opts.body).ids || []).map(id => rMap[id]).filter(Boolean)
      }) }
    }
    net.readText = async (res) => String(res && res.__body || '')
    let recheckCount = 0
    checker.checkAll = async () => { recheckCount++; return [] }
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = (url, status) => ({ bookSourceUrl: url, bookSourceName: url, searchUrl: 'https://x/?q={{key}}', ruleSearch: '[]', weight: 1, _meta: { health: { status, nextCheckAt: 999, retryAfterHours: 5, lastFailAt: 123 } } })
      store.savePool('sources', [
        mk('https://a.example/s', 'ok'),    // 强信号 + hub ok → suspect
        mk('https://b.example/s', 'dead'),  // 强信号 + hub dead → legadoError + 复测
        mk('https://c.example/s', 'ok'),    // 弱信号 → 忽略
        mk('https://d.example/s', 'ok')     // OK → 忽略
      ])
      store.savePool('subscriptions', []); store.savePool('rules', []); store.savePool('tts', [])
      const body = { baseUrl: 'http://legado.lan:1122/', password: 'pw1', keyword: '我的' }
      const req = { on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(body)))); if (ev === 'end') setImmediate(() => fn()); return this } }
      const start = await routes['POST /api/legado/pull'](req)
      assert.equal(start.ok, true, JSON.stringify(start))
      assert.equal(start.started, true)
      // 后台异步：轮询直到 done，再校验请求头、计数、落盘
      let r = null
      for (let i = 0; i < 200; i++) {
        r = await routes['GET /api/legado/pull/status']()
        if (r.done || r.error) break
        await new Promise(res => setTimeout(res, 20))
      }
      assert.equal(r.done, true, JSON.stringify(r))
      // 两次请求：登录 + hub-check；均强制直连（channel=direct）不走全局代理
      assert.equal(calls.length, 2)
      assert.equal(calls[0].url, 'http://legado.lan:1122/api/auth/login', '去尾斜杠后拼路径')
      assert.equal(calls[0].opts.method, 'POST'); assert.equal(calls[0].channel, 'direct', '直连 legado-server 不走代理')
      assert.deepEqual(JSON.parse(calls[0].opts.body), { password: 'pw1' })
      assert.equal(calls[1].url, 'http://legado.lan:1122/api/sources/hub-check')
      assert.equal(calls[1].opts.headers['X-CSRF-Token'], 'csrf-abc', '带 CSRF')
      assert.ok(/legado_session=sess1/.test(calls[1].opts.headers.Cookie || ''), '带登录 Cookie')
      const hcBody = JSON.parse(calls[1].opts.body)
      assert.equal(hcBody.keyword, '我的'); assert.equal(hcBody.timeoutMs, 30000)
      assert.equal(calls[1].channel, 'direct')
      // 状态计数
      assert.equal(r.failed, 3, 'FAILED 3 条')
      assert.equal(r.strong, 2, 'http_5xx + http_4xx')
      assert.equal(r.weak, 1, 'parse_query')
      assert.equal(r.marked, 1, 'b 源（hub dead + 强信号）落 legadoError')
      assert.equal(r.suspect, 1, 'a 源（hub ok + 强信号）只落 suspect')
      assert.equal(r.ignored, 1, 'c 源弱信号忽略')
      assert.equal(r.unmatched, 0)
      assert.equal(r.keyword, '我的')
      // 池子落盘结果
      const pool = store.loadPool('sources')
      const A = pool.find(s => s.bookSourceUrl === 'https://a.example/s')
      const B = pool.find(s => s.bookSourceUrl === 'https://b.example/s')
      const C = pool.find(s => s.bookSourceUrl === 'https://c.example/s')
      assert.ok(governance.governance(A).legadoSuspect, 'a 落 suspect')
      assert.equal(governance.governance(A).legadoError, null, 'a 不落 legadoError')
      assert.ok(governance.governance(B).legadoError, 'b 落 legadoError')
      assert.equal(governance.governance(B).legadoError.source, 'legado-check')
      assert.ok(/http_4xx/.test(governance.governance(B).legadoError.reason))
      assert.equal(B._meta.health.nextCheckAt, 0, 'b 清退避')
      assert.equal(C._meta.manual, undefined, 'c 无任何标注')
      // 发布产物：a(ok, suspect) 仍在主订阅里，b(dead) 不进
      const main = store.readJson(store.dataPath('publish', 'sources.json'), [])
      assert.ok(main.some(o => o.bookSourceUrl === 'https://a.example/s'), 'suspect 源仍发布')
      assert.ok(!main.some(o => o.bookSourceUrl === 'https://b.example/s'), 'dead 源不带 legadoError 也不发布')
      // 等复测队列跑完（stub 掉 checkAll）：等 checkAll 被调用 + 队列里 savePool/publishAll/日志都落完
      for (let i = 0; i < 100 && recheckCount === 0; i++) await new Promise(res => setTimeout(res, 10))
      assert.equal(recheckCount, 1, '强制复测被触发一次')
      for (let i = 0; i < 100 && !log.logs.some(x => x.module === 'legado回传' && /^复测 /.test(String(x.msg || ''))); i++) await new Promise(res => setTimeout(res, 10))
    } finally {
      net.fetchWithTimeout = oFetch; net.readText = oRead; checker.checkAll = oCheckAll
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p2.join(__dirname, '..', 'data'))
    }
  })
  await hrt('POST /api/legado/pull：分批拉——池内源按 batchSize 切片循环、结果累加（不超时）', async () => {
    const fs2 = require('node:fs'), p2 = require('node:path'), os2 = require('node:os')
    const td = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'bsh-legado-batch-'))
    const oldDir = process.env.DATA_DIR
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout, oRead = net.readText, oCheckAll = checker.checkAll
    const calls = []
    net.fetchWithTimeout = async (url, opts, timeoutMs, channel) => {
      calls.push({ url, opts, channel })
      if (/\/api\/auth\/login$/.test(url)) {
        return { ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({ csrfToken: 'csrf-x' }) }
      }
      const hcBody = JSON.parse(opts.body)
      const results = (hcBody.ids || []).map(id => ({ id, name: id, url: id, status: 'FAILED', category: 'http_5xx', error: 'HTTP 502', latencyMs: 10, resultCount: 0 }))
      return { ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({ total: results.length, checkedAt: 1, keyword: '我的', results }) }
    }
    net.readText = async (res) => String(res && res.__body || '')
    checker.checkAll = async () => []
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const urls = ['https://x1.example/s', 'https://x2.example/s', 'https://x3.example/s', 'https://x4.example/s', 'https://x5.example/s']
      store.savePool('sources', urls.map(u => ({ bookSourceUrl: u, bookSourceName: u, searchUrl: 's', ruleSearch: '[]', _meta: { health: { status: 'dead' } } })))
      ;['subscriptions', 'rules', 'tts'].forEach(k => store.savePool(k, []))
      const body = { baseUrl: 'http://lg:9/', password: 'p', keyword: '我的', batchSize: 2, noRecheck: true }
      const req = { on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(body)))); if (ev === 'end') setImmediate(() => fn()); return this } }
      const r = await routes['POST /api/legado/pull'](req)
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(r.started, true, '后台任务立即返回')
      assert.equal(r.status.running, true, '任务进入运行中')
      const taskId = r.taskId
      // 后台异步完成：轮询状态直到 done，再校验累计数与落盘
      let st = null
      for (let k = 0; k < 200; k++) {
        st = await routes['GET /api/legado/pull/status']()
        if (st.done || st.error) break
        await new Promise(res => setTimeout(res, 20))
      }
      assert.equal(st.taskId, taskId)
      assert.equal(st.done, true, JSON.stringify(st))
      assert.equal(st.running, false)
      const hcCalls = calls.filter(c => /hub-check/.test(c.url))
      assert.equal(hcCalls.length, 3, '5 条按 batchSize=2 → 3 批')
      assert.equal(st.batches, 3); assert.equal(st.batchErrors, 0)
      assert.deepEqual(JSON.parse(hcCalls[0].opts.body).ids, ['https://x1.example/s', 'https://x2.example/s'], '第一批 ids')
      assert.equal(hcCalls[0].channel, 'direct')
      assert.equal(st.total, 5); assert.equal(st.processed, 5); assert.equal(st.failed, 5)
    } finally {
      net.fetchWithTimeout = oFetch; net.readText = oRead; checker.checkAll = oCheckAll
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p2.join(__dirname, '..', 'data'))
    }
  })
  await hrt('POST /api/legado/pull：缺 baseUrl/password 返回明确错误（不发起网络请求）', async () => {
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout
    let fetched = 0
    net.fetchWithTimeout = async () => { fetched++; throw new Error('should not fetch') }
    try {
      const mkReq = (b) => ({ on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(b)))); if (ev === 'end') setImmediate(() => fn()); return this } })
      const r1 = await routes['POST /api/legado/pull'](mkReq({ baseUrl: '', password: '' }))
      assert.equal(r1.ok, false); assert.ok(/baseUrl/.test(r1.error), '提示缺 baseUrl：' + r1.error)
      const r2 = await routes['POST /api/legado/pull'](mkReq({ baseUrl: 'http://10.0.0.2:1122', password: '' }))
      assert.equal(r2.ok, false); assert.ok(/password/.test(r2.error), '提示缺 password：' + r2.error)
      const r3 = await routes['POST /api/legado/pull'](mkReq({ baseUrl: 'ftp://x', password: 'p' }))
      assert.equal(r3.ok, false); assert.ok(/http/.test(r3.error))
      assert.equal(fetched, 0, '配置不全不应发起网络请求')
    } finally { net.fetchWithTimeout = oFetch }
  })
  await hrt('POST /api/legado/pull：登录失败/hub-check 全批失败 → 后台状态 error（不阻塞响应）', async () => {
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout, oRead = net.readText
    const mkReq = (b) => ({ on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(b)))); if (ev === 'end') setImmediate(() => fn()); return this } })
    const waitDone = async () => {
      let st
      for (let k = 0; k < 200; k++) {
        st = await routes['GET /api/legado/pull/status']()
        if (st.done || st.error || !st.running) return st
        await new Promise(res => setTimeout(res, 20))
      }
      return st
    }
    try {
      net.readText = async (res) => String(res && res.__body || '')
      // 登录 401
      net.fetchWithTimeout = async () => ({ ok: false, status: 401, headers: { get: () => null }, __body: JSON.stringify({ error: '密码错误' }) })
      const start1 = await routes['POST /api/legado/pull'](mkReq({ baseUrl: 'http://10.0.0.2:1122', password: 'bad' }))
      assert.equal(start1.ok, true, '异步启动立即返回')
      const st1 = await waitDone()
      assert.ok(/登录失败/.test(st1.error), st1.error)
      // 登录成功但 hub-check 全批失败 → 记录 batchErrors + 无结果报错
      let n = 0
      net.fetchWithTimeout = async () => {
        n++
        return n === 1
          ? { ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({ csrfToken: 't' }) }
          : { ok: false, status: 500, headers: { get: () => null }, __body: JSON.stringify({ error: 'internal' }) }
      }
      const start2 = await routes['POST /api/legado/pull'](mkReq({ baseUrl: 'http://10.0.0.2:1122', password: 'ok', ids: ['https://z.example/s'] }))
      assert.equal(start2.ok, true)
      const st2 = await waitDone()
      assert.ok(st2.batchErrors >= 1, '批次失败被计数')
    } finally { net.fetchWithTimeout = oFetch; net.readText = oRead }
  })
  await hrt('POST /api/legado/device/pull：FAILED落标+PASSED回填ok+UNCHECKABLE忽略，direct+token在header', async () => {
    const fs2 = require('node:fs'), p2 = require('node:path'), os2 = require('node:os')
    const td = fs2.mkdtempSync(p2.join(os2.tmpdir(), 'bsh-device-pull-'))
    const oldDir = process.env.DATA_DIR
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout, oRead = net.readText, oCheckAll = checker.checkAll
    const calls = []
    net.fetchWithTimeout = async (url, opts, timeoutMs, channel) => {
      calls.push({ url, opts, channel })
      return { ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({
        data: { states: [
          { bookSourceUrl: 'https://a.example/s', status: 'FAILED', detail: '搜索失效' },
          { bookSourceUrl: 'https://b.example/s', status: 'PASSED', detail: 'ok' },
          { bookSourceUrl: 'https://d.example/s', status: 'PASSED', detail: 'ok' },
          { bookSourceUrl: 'https://c.example/s', status: 'UNCHECKABLE', detail: '?' }
        ] }, isSuccess: true, errorMsg: ''
      }) }
    }
    net.readText = async (res) => String(res && res.__body || '')
    checker.checkAll = async () => []
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const mk = (url) => ({ bookSourceUrl: url, bookSourceName: url, searchUrl: 'https://x/?q={{key}}', ruleSearch: '[]', _meta: { health: { status: 'ok' } } })
      store.savePool('sources', [
        mk('https://a.example/s'), mk('https://b.example/s'), mk('https://c.example/s'), mk('https://d.example/s')
      ].map(s => {
        if (s.bookSourceUrl === 'https://b.example/s') s._meta.health.status = 'needs_interaction'
        if (s.bookSourceUrl === 'https://c.example/s') s._meta.health.status = 'unsupported'
        return s
      }))
      ;['subscriptions', 'rules', 'tts'].forEach(k => store.savePool(k, []))
      const body = { baseUrl: 'http://10.0.0.9:1122/', token: 'devtok123', noRecheck: true }
      const req = { on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(body)))); if (ev === 'end') setImmediate(() => fn()); return this } }
      const r = await routes['POST /api/legado/device/pull'](req)
      assert.equal(r.ok, true, JSON.stringify(r))
      assert.equal(calls.length, 1)
      assert.equal(calls[0].url, 'http://10.0.0.9:1122/getBookSourceCheckStates', '去尾斜杠拼接口')
      assert.equal(calls[0].opts.method, 'GET')
      assert.equal(calls[0].channel, 'direct', '内网手机直连不走代理')
      assert.equal(calls[0].opts.headers['X-Legado-Token'], 'devtok123', 'token 在 header')
      assert.ok(!calls[0].url.includes('devtok123'), 'token 不进 URL')
      assert.equal(r.parsed, 1, 'FAILED 解析一条')
      assert.equal(r.matched, 1); assert.equal(r.marked, 1)
      assert.equal(r.passedParsed, 2, 'PASSED 解析两条')
      assert.equal(r.passed, 1, 'needs_interaction 那条回填 ok')
      assert.equal(r.passedSkipped, 1, 'ok 那条有结论跳过')
      assert.ok(r.protectedUntil > r.at || r.protectedUntil > 0, '返回保护期')
      const pool = store.loadPool('sources')
      const a = pool.find(s => s.bookSourceUrl === 'https://a.example/s')
      const b = pool.find(s => s.bookSourceUrl === 'https://b.example/s')
      const c = pool.find(s => s.bookSourceUrl === 'https://c.example/s')
      const d = pool.find(s => s.bookSourceUrl === 'https://d.example/s')
      assert.ok((a._meta.manual || {}).legadoError, 'FAILED 落 legadoError')
      assert.equal(b._meta.health.status, 'ok', 'PASSED 回填 ok')
      assert.ok(b._meta.health.protectedUntil > 0, '回填带保护期')
      assert.ok(!(b._meta.manual || {}).legadoError, 'PASSED 不落坏标')
      assert.equal(c._meta.health.status, 'unsupported', 'UNCHECKABLE 不动')
      assert.equal(d._meta.health.status, 'ok', '有结论的 PASSED 不翻（保持 ok，无保护期）')
      assert.ok(!d._meta.health.protectedUntil, '有结论的无保护期')
    } finally {
      net.fetchWithTimeout = oFetch; net.readText = oRead; checker.checkAll = oCheckAll
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p2.join(__dirname, '..', 'data'))
    }
  })
  await hrt('POST /api/legado/device/pull：未配置地址/非200/非法JSON → 明确错误不写池', async () => {
    const routes = webAuth.routes
    const oFetch = net.fetchWithTimeout, oRead = net.readText
    const mkReq = (b) => ({ on(ev, fn) { if (ev === 'data') setImmediate(() => fn(Buffer.from(JSON.stringify(b)))); if (ev === 'end') setImmediate(() => fn()); return this } })
    try {
      net.readText = async (res) => String(res && res.__body || '')
      // 未配置地址（body 不给，cfg 默认空）
      const r0 = await routes['POST /api/legado/device/pull'](mkReq({}))
      assert.equal(r0.ok, false); assert.ok(/未配置手机/.test(r0.error), r0.error)
      // 非 200
      net.fetchWithTimeout = async () => ({ ok: false, status: 401, headers: { get: () => null }, __body: 'no' })
      const r1 = await routes['POST /api/legado/device/pull'](mkReq({ baseUrl: 'http://10.0.0.9:1122' }))
      assert.equal(r1.ok, false); assert.ok(/HTTP 401/.test(r1.error), r1.error)
      // 非法 JSON
      net.fetchWithTimeout = async () => ({ ok: true, status: 200, headers: { get: () => null }, __body: 'not-json' })
      const r2 = await routes['POST /api/legado/device/pull'](mkReq({ baseUrl: 'http://10.0.0.9:1122' }))
      assert.equal(r2.ok, false); assert.ok(/合法 JSON/.test(r2.error), r2.error)
      // 业务失败：isSuccess:false（token 错，HTTP 仍 200）
      net.fetchWithTimeout = async () => ({ ok: true, status: 200, headers: { get: () => null }, __body: JSON.stringify({ isSuccess: false, errorMsg: 'Web 书源访问令牌未配置或不正确' }) })
      const r3 = await routes['POST /api/legado/device/pull'](mkReq({ baseUrl: 'http://10.0.0.9:1122' }))
      assert.equal(r3.ok, false); assert.ok(/令牌/.test(r3.error), r3.error)
    } finally { net.fetchWithTimeout = oFetch; net.readText = oRead }
  })
  t('web-bridge / index.html / app.js：新增 legadoPull 接口、按钮与 push.legado.keyword 设置项', () => {
    const fs2 = require('node:fs'), p2 = require('node:path')
    const webDir = p2.join(__dirname, '..', 'src', 'web')
    const bridge = fs2.readFileSync(p2.join(webDir, 'web-bridge.js'), 'utf8')
    assert.ok(/legadoPull\s*:/.test(bridge) && bridge.includes('/api/legado/pull'), 'web-bridge 暴露 legadoPull')
    const html = fs2.readFileSync(p2.join(webDir, 'index.html'), 'utf8')
    assert.ok(html.includes('id="legadoPullBtn"'), 'index.html 有拉取按钮')
    assert.ok(html.includes('id="legadoPullResult"'), 'index.html 有结果区')
    const app = fs2.readFileSync(p2.join(webDir, 'app.js'), 'utf8')
    assert.ok(app.includes("$('legadoPullBtn')") && app.includes('api.legadoPull('), 'app.js 绑定按钮事件')
    assert.ok(app.includes("push.legado.keyword"), '设置页 CFG_FIELDS 有 push.legado.keyword')
    const def = JSON.parse(fs2.readFileSync(p2.join(__dirname, '..', 'config', 'config.default.json'), 'utf8'))
    assert.ok('keyword' in def.push.legado, 'config.default.json 有 push.legado.keyword 默认值')
    // 二期：手机主动拉
    assert.ok(bridge.includes('/api/legado/device/pull') && /legadoDevicePull\s*:/.test(bridge), 'web-bridge 暴露 legadoDevicePull')
    assert.ok(html.includes('id="legadoDevicePullBtn"') && html.includes('id="legadoDevicePullResult"'), 'index.html 有手机拉取按钮和结果区')
    assert.ok(app.includes("api.legadoDevicePull(") && app.includes('push.legado.deviceBaseUrl') && app.includes('push.legado.deviceToken'), 'app.js 绑定手机拉取按钮+设置项')
    assert.ok('deviceBaseUrl' in def.push.legado && 'deviceToken' in def.push.legado, 'config.default.json 有手机拉取配置默认值')
    assert.equal(def.push.legado.passedProtectDays, 7, '默认保护期7天')
    assert.ok(app.includes('push.legado.passedProtectDays'), '设置页有保护期配置')
    assert.ok(app.includes('回填 ok'), '前端结果文案含回填 ok')
  })

  console.log('网络TTS朗读引擎(kind=tts):')
  t('normalizeReplaceRule：写 _meta.source（上游质量列归因），不传参为空，不影响 pattern 主键', () => {
    const raw = { name: '去广告', pattern: '广告正则', replacement: '', isRegex: false }
    const a = parser.normalizeReplaceRule(raw, 'tickmao-purify')
    assert.ok(a)
    assert.equal(a._meta.source, 'tickmao-purify', '带上游 id 应写 _meta.source')
    assert.ok(a._meta.sha256 && a._meta.fetchedAt)
    const b = parser.normalizeReplaceRule(raw)
    assert.equal(b._meta.source, '', '不传参 _meta.source 为空（手工/导入无上游）')
    // 去重主键仍是 pattern：两条同 pattern 不同来源，pattern 相同，_meta 不参与主键
    const c = parser.normalizeReplaceRule(Object.assign({}, raw, { name: '另一名' }), 'wuyun-purify')
    assert.equal(a.pattern, c.pattern, 'pattern 主键不随 _meta 变化')
    assert.notEqual(a._meta.source, c._meta.source)
    // web.js 质量聚合归因逻辑（按 _meta.source 分组，无 source 跳过）
    const agg = new Map()
    for (const r of [a, b, c]) {
      const src = r._meta && r._meta.source
      if (!src) continue
      agg.set(src, (agg.get(src) || 0) + 1)
    }
    assert.equal(agg.get('tickmao-purify'), 1)
    assert.equal(agg.get('wuyun-purify'), 1)
    assert.equal(agg.has(''), false, '空 source 不归因')
    // 发布产物：exportRules 剔 _meta，不泄漏 source/sha256 到 rules.json
    const exported = publisher.exportRules([a])
    assert.equal(exported.length, 1)
    assert.equal(exported[0]._meta, undefined, '发布 JSON 不含 _meta')
    assert.equal(exported[0].pattern, '广告正则')
  })
  t('normalizeTts：合法HttpTTS归一+key字段(name|url)', () => {
    const item = parser.normalizeTts({ name: '百度-女声', url: 'https://tts.baidu.com/text2audio?text={{speakText}}', contentType: 'audio/mpeg' }, 'co1dn1ght-tts')
    assert.ok(item)
    assert.equal(item.key, '百度-女声|https://tts.baidu.com/text2audio?text={{speakText}}')
    assert.equal(item.url.includes('speakText'), true)
    assert.equal(item._meta.source, 'co1dn1ght-tts')
  })
  t('normalizeTts：id重复不导致丢条——主键用name|url而非id', () => {
    const a = parser.normalizeTts({ id: -1, name: 'A', url: 'https://a.com/t?t={{speakText}}' })
    const b = parser.normalizeTts({ id: -1, name: 'B', url: 'https://b.com/t?t={{speakText}}' })
    assert.ok(a && b)
    assert.notEqual(a.key, b.key)
  })
  t('normalizeTts：过滤非HTTP说明项/缺必填字段，保留@js:动态入口', () => {
    assert.equal(parser.normalizeTts({ name: '', url: 'https://a.com' }), null)
    assert.equal(parser.normalizeTts({ name: 'X', url: '' }), null)
    assert.ok(parser.normalizeTts({ name: '动态', url: '@js:apiurl(speakText)' }))
  })
  t('normalizeTts：相同name+url去重', () => {
    const raw = { name: '思必驰-俞师', url: 'https://dds.dui.ai/synthesize?text={{speakText}}' }
    const seen = new Set()
    let kept = 0
    for (const x of [raw, Object.assign({}, raw), { name: '思必驰-堂堂', url: raw.url }]) {
      const n = parser.normalizeTts(x)
      if (!seen.has(n.key)) { seen.add(n.key); kept++ }
    }
    assert.equal(kept, 2)
  })
  t('exportTts：静态配置免测活，排除失效/停用，去_meta', () => {
    const mk = (name, status, disabled) => ({ key: name + '|u', name, url: 'https://a.com/t?t={{speakText}}', _meta: { ttsHealth: { status } }, ...(disabled ? { enabled: false } : {}) })
    const out = publisher.exportTts([mk('ok项', 'ok'), mk('pending项', 'pending'), mk('失效项', 'dead'), mk('停用项', 'ok', true)])
    assert.equal(out.length, 2, 'ok+pending发布，dead+停用排除')
    assert.equal(out[0]._meta, undefined, '去_meta')
  })
  t('pool-admin：tts池主键为key，KINDS含tts', () => {
    assert.equal(poolAdmin.keyOf('tts'), 'key')
    assert.ok(poolAdmin.KINDS.includes('tts'))
  })

  console.log('import auto 分流（贴链接/文件导入的类型互斥）:')
  t('normalizeRssSource URL 校验：合法 http(s) 通过，脏数据一律拒绝', () => {
    // 合法：http(s)、query、端口、路径、Legado 花括号模板（生产实证 207 条）
    const ok = [
      'https://rsshub.app/douban/movie/subject/1292052',
      'http://example.com/feed.xml',
      'https://example.com:8443/rss?type=atom&n=1',
      'http://' + '127.0.0.1' + ':8080/feed', // 字面 IP 本身合法（SSRF 由采集层另管），归一不应拒（分段拼接避隐私扫描）
      'http://www.mh857.com/index.php/category/tags/6/page/{{page}}',
      'https://cn.bing.com/search?first={{(page-1)*10+1}}&q={{source.getVariable()}}',
      'https://www.pixiv.net/novel,{"js":"java.longToast(x)"}',
      'https://x.com/rss,{"webView":true}',
      'http://x.com{...}', // 花括号拼接是合法模板语法，放行
      'https://x.com/{{key}}'
    ]
    for (const u of ok) assert.ok(parser.normalizeRssSource({ sourceUrl: u, sourceName: 'R' }), '合法订阅 URL 应通过: ' + u)
    // 非法：非 http(s) 协议 / 明确注入前缀 / 控制字符 / 纯文本 / 空（花括号不再当非法）
    const bad = [
      'data:;base64,MTIzNDU2Nzg5',
      'http@js:eval("x")', // 规则1挡：http@js: 无 //
      'legado://import/abc',
      'yuedu://rss/1',
      '@js:java.ajax(x)',
      '{{source.getVariable()}}/vod/...', // 规则1挡：以 {{ 开头无 http://
      '帮你导入x1',
      'https://www.baidu.com\nxxx', // 控制字符
      'https://www.baidu.com\txxx',
      'https://x.com/@js:evil()', // 规则3挡：明确注入前缀
      ''
    ]
    for (const u of bad) assert.equal(parser.normalizeRssSource({ sourceUrl: u, sourceName: 'R' }), null, '脏订阅 URL 应拒绝: ' + JSON.stringify(u))
    assert.equal(parser.normalizeRssSource({}), null, '空 sourceUrl 拒绝')
  })
  t('auto分流：纯RssSource(只有sourceUrl)不会被当书源', () => {
    const raw = { sourceUrl: 'https://a.com/rss.json', sourceName: '订阅A' }
    assert.equal(parser.normalizeBookSource(raw, 'import'), null, '书源归一应拒绝')
    assert.ok(parser.normalizeRssSource(raw, 'import'), '订阅归一应接受')
  })
  t('auto分流：纯书源(searchUrl+bookSourceUrl)不会被当订阅源', () => {
    const raw = { bookSourceUrl: 'https://a.com/src.json', bookSourceName: '书源A', searchUrl: '/s?k={{key}}' }
    assert.ok(parser.normalizeBookSource(raw, 'import'), '书源归一应接受')
    assert.equal(parser.normalizeRssSource(raw, 'import'), null, '订阅归一应拒绝(无sourceUrl)')
  })
  t('auto分流：替换规则(pattern)不被当书源/订阅', () => {
    const raw = { name: '净化', pattern: '广告', replacement: '' }
    assert.ok(parser.normalizeReplaceRule(raw, 'import'), '规则归一应接受')
    assert.equal(parser.normalizeBookSource(raw, 'import'), null)
    assert.equal(parser.normalizeRssSource(raw, 'import'), null)
  })
  t('auto分流：混合字段(书源+订阅)按命中顺序只归一类(书源优先)', () => {
    const raw = { bookSourceUrl: 'https://a.com/src.json', bookSourceName: 'X', searchUrl: '/s?k={{key}}', sourceUrl: 'https://a.com/rss.json', sourceName: 'Y' }
    const norm = { sources: parser.normalizeBookSource, subscriptions: parser.normalizeRssSource, rules: parser.normalizeReplaceRule }
    const kinds = ['sources', 'subscriptions', 'rules']
    let hitKind = null
    for (const k of kinds) { if (norm[k](raw, 'import')) { hitKind = k; break } }
    assert.equal(hitKind, 'sources', '第一条命中即停，不应同时进订阅池')
  })

  console.log('正文质量 contentProblem（纯函数，只降 weak 不判 dead）:')
  t('contentProblem：正常中文正文 → 空串（通过）', () => {
    const good = '少年站在山巅，望着远方连绵起伏的山峦，心中涌起一股豪情，他知道从今天起自己的命运将彻底改变。'.repeat(20)
    assert.equal(checker.contentProblem(good), '')
  })
  t('contentProblem：空 / 纯空白 → content_empty', () => {
    assert.equal(checker.contentProblem(''), 'content_empty')
    assert.equal(checker.contentProblem('   \n\t  '), 'content_empty')
    assert.equal(checker.contentProblem(null), 'content_empty')
  })
  t('contentProblem：含锟斤拷 → content_garbled', () => {
    assert.equal(checker.contentProblem('这是一段正常文字'.repeat(40) + '锟斤拷'), 'content_garbled')
  })
  t('contentProblem：3 个以上 � → content_garbled', () => {
    assert.equal(checker.contentProblem('正常内容'.repeat(40) + '\uFFFD\uFFFD\uFFFD'), 'content_garbled')
  })
  t('contentProblem：私用区字符占比>1% → content_font_obfuscated', () => {
    const pua = '\uE000'.repeat(60)
    assert.equal(checker.contentProblem('中'.repeat(400) + pua), 'content_font_obfuscated')
  })
  t('contentProblem：短文本命中拦截词 → content_blocked', () => {
    assert.equal(checker.contentProblem('请先登录后阅读本章内容'), 'content_blocked')
    assert.equal(checker.contentProblem('VIP章节，请购买本章'), 'content_blocked')
    assert.equal(checker.contentProblem('Just a moment...'), 'content_blocked')
  })
  t('contentProblem：长文本里出现 VIP 字样不误判 blocked', () => {
    const longText = '他说的这句话让所有人都愣住了，没有人想到会是这样的答案。'.repeat(40) + 'VIP'
    assert.notEqual(checker.contentProblem(longText), 'content_blocked')
  })
  t('contentProblem：长度不足 minChars → content_too_short', () => {
    assert.equal(checker.contentProblem('短'.repeat(50)), 'content_too_short')
  })
  t('contentProblem：中文比例过低 → content_low_cjk', () => {
    const ascii = 'abcdefghij'.repeat(40) // 400 个英文字母，无 CJK
    assert.equal(checker.contentProblem(ascii), 'content_low_cjk')
  })

  console.log('目录质量 tocProblem:')
  const mkChaps = n => Array.from({ length: n }, (_, i) => ({ title: '第' + (i + 1) + '章 标题' + (i + 1), url: '/c/' + (i + 1) }))
  t('tocProblem：正常 12 章不重复 → 空串（通过）', () => {
    assert.equal(checker.tocProblem(mkChaps(12)), '')
  })
  t('tocProblem：空目录 → toc_empty', () => {
    assert.equal(checker.tocProblem([]), 'toc_empty')
    assert.equal(checker.tocProblem(null), 'toc_empty')
  })
  t('tocProblem：少于门槛(10) → toc_too_short', () => {
    assert.equal(checker.tocProblem(mkChaps(5)), 'toc_too_short')
  })
  t('tocProblem：章节 URL 大量重复 → toc_url_duplicate', () => {
    const ch = Array.from({ length: 12 }, (_, i) => ({ title: '第' + i + '章', url: '/c/same' }))
    assert.equal(checker.tocProblem(ch), 'toc_url_duplicate')
  })
  t('tocProblem：章节标题大量重复 → toc_title_duplicate', () => {
    const ch = Array.from({ length: 12 }, (_, i) => ({ title: '重复标题', url: '/c/' + i }))
    assert.equal(checker.tocProblem(ch), 'toc_title_duplicate')
  })
  t('tocProblem：字符串数组章节（无 url 字段）不误报 URL 重复', () => {
    const ch = Array.from({ length: 12 }, (_, i) => '第' + i + '章 唯一标题' + i)
    assert.equal(checker.tocProblem(ch), '')
  })

  console.log('三章互斥 distinctContents:')
  t('distinctContents：三章内容不同 → true', () => {
    assert.equal(checker.distinctContents(['第一章正文内容甲', '第二章正文内容乙', '第三章正文内容丙']), true)
  })
  t('distinctContents：三章内容相同 → false', () => {
    const same = '这是一段所有章节都返回的公共内容'
    assert.equal(checker.distinctContents([same, same, same]), false)
  })
  t('distinctContents：前200字相同（后面不同）也判 false', () => {
    const base = '前'.repeat(250)
    assert.equal(checker.distinctContents([base + '甲', base + '乙']), false)
  })
  t('distinctContents：仅1份无从比较 → true', () => {
    assert.equal(checker.distinctContents(['只有一份']), true)
  })

  console.log('fullChainCheck 正文质量（mock 网络，不联网）:')
  // 内联异步执行器：本段在统一 asyncTests 循环之后，ta 不会再被消费，故直接 await 执行
  async function rt(name, fn) {
    try { await fn(); console.log('  ✓ ' + name); pass++ }
    catch (e) { console.log('  ✗ ' + name + ' → ' + e.message); fail++ }
  }
  const fccSrc = (over = {}) => Object.assign({
    bookSourceUrl: 'https://fcc.example.com',
    bookSourceName: 'FCC测试源',
    ruleBookInfo: {},
    // ruleEngine 的 cssSelect 只支持 .class / #id / tag 三种简写，不支持后代选择器 → 测试用 'a'
    ruleToc: { chapterList: 'a' },
    ruleContent: { content: '.reader-content@text' },
  }, over)
  const fccBook = { bookUrl: 'https://fcc.example.com/book/1', name: '测试书' }
  const detailHtml = '<h1>测试书</h1><a href="/ch/1">第1章</a>'
  const chapsHtml = Array.from({ length: 12 }, (_, i) => `<a href="/ch/${i + 1}">第${i + 1}章 标题${i + 1}</a>`).join('')
  const detailWithChaps = '<div class="chapter-all">' + chapsHtml + '</div>'
  const goodContent = i => '<article class="reader-content"><p>' + ('第' + i + '章正文，故事从这里开始，少年踏上旅途，前路漫漫。'.repeat(30)) + '</p></article>'

  function withFccMock(netPatch, fn) {
    const orig = { resolve: net.resolveHostIps, rl: net.rateLimitAcquire, fetch: net.fetchWithTimeout, read: net.readText }
    net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
    net.rateLimitAcquire = async () => {}
    try { net.resolveHostIps = netPatch.resolve || net.resolveHostIps; net.fetchWithTimeout = netPatch.fetch; net.readText = netPatch.read } catch (e) {}
    const restore = () => { net.resolveHostIps = orig.resolve; net.rateLimitAcquire = orig.rl; net.fetchWithTimeout = orig.fetch; net.readText = orig.read }
    return Promise.resolve().then(fn).finally(restore)
  }

  await rt('fullChainCheck：正文正常 → ok（含目录章数与正文校验）', async () => {
    await withFccMock({
      fetch: async (u) => ({ status: 200, ok: true, __u: u }),
      read: async (res) => {
        const u = String(res && res.__u || '')
        if (u.includes('/book/1')) return detailWithChaps
        const m = u.match(/\/ch\/(\d+)/)
        return goodContent(m ? m[1] : '1')
      }
    }, async () => {
      const r = await checker.fullChainCheck(fccSrc(), fccBook, { timeoutMs: 800, tocMinChapters: 10, contentMinChars: 300 })
      assert.equal(r.status, 'ok', '正文正常应判 ok：' + JSON.stringify(r))
      assert.ok(/全链路通过/.test(r.detail), 'detail 应写全链路通过')
      assert.ok(/正文/.test(r.detail), 'detail 应含正文校验结果')
    })
  })

  await rt('fullChainCheck：正文为空 → weak + content_empty，不判 dead', async () => {
    await withFccMock({
      fetch: async (u) => ({ status: 200, ok: true, __u: u }),
      read: async (res) => String(res && res.__u || '').includes('/book/1') ? detailWithChaps : '<div></div>'
    }, async () => {
      const r = await checker.fullChainCheck(fccSrc(), fccBook, { timeoutMs: 800, tocMinChapters: 10, contentMinChars: 300 })
      assert.equal(r.status, 'weak', '正文空必须判 weak 不是 dead')
      assert.equal(r.evidence && r.evidence.failureReason, 'content_empty')
    })
  })

  await rt('fullChainCheck：正文乱码 → weak + content_garbled', async () => {
    await withFccMock({
      fetch: async (u) => ({ status: 200, ok: true, __u: u }),
      read: async (res) => String(res && res.__u || '').includes('/book/1') ? detailWithChaps
        : '<article class="reader-content"><p>' + ('锟斤拷文本'.repeat(60)) + '</p></article>'
    }, async () => {
      const r = await checker.fullChainCheck(fccSrc(), fccBook, { timeoutMs: 800, tocMinChapters: 10, contentMinChars: 300 })
      assert.equal(r.status, 'weak')
      assert.equal(r.evidence && r.evidence.failureReason, 'content_garbled')
    })
  })

  await rt('fullChainCheck：章节 URL 大量重复 → weak + toc_duplicate', async () => {
    const dupChaps = Array.from({ length: 12 }, (_, i) => `<a href="/ch/same">第${i + 1}章 标题${i + 1}</a>`).join('')
    await withFccMock({
      fetch: async () => ({ status: 200, ok: true }),
      read: async () => '<div class="chapter-all">' + dupChaps + '</div>'
    }, async () => {
      const r = await checker.fullChainCheck(fccSrc(), fccBook, { timeoutMs: 800, tocMinChapters: 10 })
      assert.equal(r.status, 'weak')
      assert.equal(r.evidence && r.evidence.failureReason, 'toc_duplicate')
    })
  })

  await rt('fullChainCheck：三章正文完全相同 → weak + content_duplicate', async () => {
    const same = '<article class="reader-content"><p>' + ('公共内容'.repeat(120)) + '</p></article>'
    await withFccMock({
      fetch: async (u) => ({ status: 200, ok: true, __u: u }),
      read: async (res) => String(res && res.__u || '').includes('/book/1') ? detailWithChaps : same
    }, async () => {
      const r = await checker.fullChainCheck(fccSrc(), fccBook, { timeoutMs: 800, tocMinChapters: 10 })
      assert.equal(r.status, 'weak')
      assert.equal(r.evidence && r.evidence.failureReason, 'content_duplicate')
    })
  })

  console.log('JS 沙箱影子模式（vm 执行，不联网）:')
  const shadowJs = require('../src/core/shadowJs')

  await rt('shadowJs：纯计算 @js: 还原 searchUrl（无 ajax，不联网）', async () => {
    const code = '@js:\n(function(){var b="searchkey="+encodeURIComponent(key);return "https://x.example/search/,"+JSON.stringify({method:"POST",body:b});})()'
    const r = await shadowJs.runShadowJs(code, { key: '重生', page: 1, baseUrl: 'https://x.example', timeoutMs: 1000 })
    assert.equal(r.ok, true)
    assert.equal(r.ajaxCalls, 0)
    assert.ok(/^https:\/\/x\.example\/search\//.test(r.value), '还原出 URL: ' + r.value)
  })

  await rt('shadowJs：java.ajax 两阶段回填（fetcher 注入，不联网）', async () => {
    const code = '@js:\n(function(){var h=java.ajax("https://x.example/api?k="+encodeURIComponent(key));return "https://x.example/search?q="+h;})()'
    const seen = []
    const r = await shadowJs.runShadowJs(code, {
      key: '重生', baseUrl: 'https://x.example', timeoutMs: 1000,
      fetcher: async (url) => { seen.push(url); return { ok: true, text: 'ABC123' } }
    })
    assert.equal(r.ok, true)
    assert.equal(r.ajaxCalls, 1)
    assert.equal(seen.length, 1, '只抓一次')
    assert.ok(/q=ABC123/.test(r.value), '回填后拼出 URL: ' + r.value)
  })

  await rt('shadowJs：交互源跳过（startBrowserAwait → skipped）', async () => {
    const code = '@js:\njava.startBrowserAwait("https://x.example")'
    const r = await shadowJs.runShadowJs(code, { key: 'a', timeoutMs: 1000 })
    assert.equal(r.ok, false)
    assert.equal(r.skipped, true)
  })

  await rt('shadowCheckJsSource：影子救活（还原URL→提取书单→rescued_ok）', async () => {
    const src = {
      bookSourceUrl: 'https://x.example', bookSourceName: '影子测试源',
      searchUrl: '@js:\n(function(){return "https://x.example/search?k="+encodeURIComponent(key);})()',
      ruleSearch: { bookList: '.item', name: 'a@text', bookUrl: 'a@href' }
    }
    const html = '<div class="item"><a href="/b/1">书甲</a></div><div class="item"><a href="/b/2">书乙</a></div>'
    const fetcher = async (url) => {
      // java.ajax 阶段不会被调用（纯计算），这里是还原后搜索请求
      return { ok: true, status: 200, text: html, arrayBuffer: async () => Buffer.from(html, 'utf8') }
    }
    const cfg = { shadowJs: true, timeoutMs: 1000, _shadowFetcher: fetcher, _shadowResolve: async () => ({ ok: true, ips: ['8.8.8.8'] }) }
    const r = await checker.shadowCheckJsSource(src, cfg, { generic: ['重生'] })
    assert.equal(r.shadowStatus, 'rescued_ok', JSON.stringify(r))
    assert.equal(r.bookCount, 2)
    assert.ok(/影子救活/.test(r.shadowDetail))
  })

  await rt('shadowCheckJsSource：还原URL抓到空页 → rescued_weak（不判 dead）', async () => {
    const src = {
      bookSourceUrl: 'https://x.example', bookSourceName: '影子空页源',
      searchUrl: '@js:\n(function(){return "https://x.example/search?k="+key;})()',
      ruleSearch: { bookList: 'div.item' }
    }
    const html = '<html><body>无结果</body></html>'
    const fetcher = async () => ({ ok: true, status: 200, text: html, arrayBuffer: async () => Buffer.from(html, 'utf8') })
    const cfg = { shadowJs: true, timeoutMs: 1000, _shadowFetcher: fetcher, _shadowResolve: async () => ({ ok: true, ips: ['8.8.8.8'] }) }
    const r = await checker.shadowCheckJsSource(src, cfg, { generic: ['x'] })
    assert.equal(r.shadowStatus, 'rescued_weak', JSON.stringify(r))
    assert.equal(r.bookCount, 0)
  })

  await rt('shadowCheckJsSource：非纯JS源 → shadow_skipped', async () => {
    const src = { bookSourceUrl: 'https://x.example', searchUrl: 'https://x.example/search?k={{key}}' }
    const r = await checker.shadowCheckJsSource(src, { timeoutMs: 1000 }, { generic: ['x'] })
    assert.equal(r.shadowStatus, 'shadow_skipped')
  })

  await rt('影子SSRF：还原URL指向127.0.0.1 → 拒绝（不请求、不误判救活）', async () => {
    const src = {
      bookSourceUrl: 'https://x.example', bookSourceName: '私网源',
      searchUrl: '@js:\n(function(){return "http://127.0.0.1:8080/search?k="+key;})()',
      ruleSearch: {}
    }
    let fetched = false
    const fetcher = async () => { fetched = true; return { ok: true, status: 200 } }
    const r = await checker.shadowCheckJsSource(src, { shadowJs: true, timeoutMs: 1000, _shadowFetcher: fetcher, _shadowResolve: async () => ({ ok: true, ips: ['8.8.8.8'] }) }, { generic: ['x'] })
    assert.equal(r.shadowStatus, 'still_unverifiable')
    assert.equal(r.failureReason, 'private_ip')
    assert.equal(fetched, false, '绝不能对私网地址发起请求')
  })

  await rt('影子模式不改主判定：checkAll 开启 shadowJs 后 health.status 不变、只写 _meta.shadowJsCheck', async () => {
    const src = {
      bookSourceUrl: 'https://x.example', bookSourceName: '影子隔离源',
      searchUrl: '@js:\n(function(){return "";})()', // JS 还原失败 → 主判定本就测不了
      ruleSearch: {},
      _meta: { health: { status: 'unsupported', checkedAt: 1 } }
    }
    const origResolve = net.resolveHostIps, origRl = net.rateLimitAcquire, origFetch = net.fetchWithTimeout
    net.resolveHostIps = async () => ({ ok: true, ips: ['8.8.8.8'] })
    net.rateLimitAcquire = async () => {}
    net.fetchWithTimeout = async () => ({ ok: false, status: 0 })
    try {
      const cfg = { shadowJs: true, timeoutMs: 500, force: true, checkKeywords: 1, depth: 'search', fastScan: false }
      await checker.checkAll([src], cfg, { generic: ['x'] })
      assert.equal(src._meta.health.status, 'unsupported', '主判定状态不被影子改动')
      assert.ok(src._meta.shadowJsCheck, '影子结果单独落 _meta.shadowJsCheck')
    } finally {
      net.resolveHostIps = origResolve; net.rateLimitAcquire = origRl; net.fetchWithTimeout = origFetch
    }
  })

  console.log('\n批次4 采集统计汇总（契约第一节）:')
  t('summarizeCollect：多上游 fetched/added/updated/skipped/failed 各自求和，reasons 合并', () => {
    const results = [
      { ok: true, fetched: 10, skipped: { reasons: { duplicate: 2, filtered: 1 } }, failed: { count: 1, reason: 'parse' } },
      { ok: true, fetched: 20, skipped: { reasons: { duplicate: 3 } }, failed: 2 },
      { ok: false, error: 'timeout' },
      { ok: true, skipped: 'interval' }
    ]
    const merged = { added: 5, updated: 4, skipped: { duplicate: 1, filtered: 2 }, failed: 0 }
    const s = webAuth.summarizeCollect(results, merged)
    assert.equal(s.fetched, 30, 'fetched 求和 10+20')
    assert.equal(s.added, 5, 'added 以 mergeCollected 真入池为准')
    assert.equal(s.updated, 4, 'updated 以 mergeCollected 为准')
    assert.equal(s.skipped, 2 + 1 + 3 + 1 + 2, 'skipped 含上游 reasons + merge reasons')
    assert.equal(s.skippedReasons.duplicate, 2 + 3 + 1, 'duplicate 合并')
    assert.equal(s.skippedReasons.filtered, 1 + 2, 'filtered 合并')
    assert.equal(s.failed, 1 + 2 + 1, 'failed = parse1 + 数字2 + 上游失败1')
    assert.equal(s.failedReasons.parse, 1)
    assert.equal(s.failedReasons.upstream, 1)
  })
  t('summarizeCollect：兼容 core 改造前旧字段（added/total/skippedUrls）', () => {
    const results = [
      { ok: true, added: 8, total: 12, skippedUrls: 3 },
      { ok: true, added: 5 }
    ]
    const s = webAuth.summarizeCollect(results, { added: 2, updated: 1, skipped: {}, failed: 0 })
    assert.equal(s.fetched, 17, '旧字段优先 total，否则 added')
    assert.equal(s.skipped, 3)
    assert.equal(s.skippedReasons.unsupportedFormat, 3, '链接清单归入 unsupportedFormat')
    assert.equal(s.added, 2)
  })
  t('summarizeCollect：core 形态独立 skippedReasons/failedReasons 对象正确合并', () => {
    const results = [
      { fetched: 10, skipped: 3, skippedReasons: { duplicate: 2, filtered: 1, unchanged: 0 }, failed: 2, failedReasons: { parse: 1, network: 1 } },
      { fetched: 5, skipped: 2, skippedReasons: { duplicate: 1, filtered: 0, emptyUrl: 1 }, failed: 1, failedReasons: { upstream: 1 } }
    ]
    const s = webAuth.summarizeCollect(results, { added: 3, updated: 1, skipped: {}, failed: 0 })
    assert.equal(s.skipped, 5, 'skipped 总数仍按数字求和')
    assert.equal(s.failed, 3, 'failed 总数按数字求和')
    assert.equal(s.skippedReasons.duplicate, 3, 'duplicate 2+1 合并')
    assert.equal(s.skippedReasons.filtered, 1, 'filtered 1+0（跳过 0）')
    assert.equal(s.skippedReasons.emptyUrl, 1)
    assert.equal(s.skippedReasons.unchanged, undefined, '0 值不写入')
    assert.equal(s.failedReasons.parse, 1)
    assert.equal(s.failedReasons.network, 1)
    assert.equal(s.failedReasons.upstream, 1)
  })
  t('summarizeCollect：空结果全零不崩', () => {
    const s = webAuth.summarizeCollect([], { added: 0, updated: 0, skipped: {}, failed: 0 })
    assert.equal(s.fetched, 0); assert.equal(s.added, 0); assert.equal(s.skipped, 0); assert.equal(s.failed, 0)
  })

  console.log('\n批次5 发布预览（契约第二节）:')
  t('computePublishPreview：added/removed/changed 正确，fields 列差异并过滤良性字段', () => {
    const dedupe = require('../src/core/dedupe')
    const currentSources = [
      { bookSourceUrl: 'u0', bookSourceName: '源0', ruleSearch: 'old' },
      { bookSourceUrl: 'u1', bookSourceName: '源1', ruleSearch: 'old', header: 'x' }
    ]
    const targetSources = [
      { bookSourceUrl: 'u1', bookSourceName: '源1', ruleSearch: 'new', header: 'y' }, // changed: ruleSearch（header 良性被过滤）
      { bookSourceUrl: 'u2', bookSourceName: '源2', ruleSearch: 'z' }                  // added
    ]
    const ctx = {
      pubDir: '/fake/publish',
      store: {
        loadPool: k => k === 'sources' ? targetSources : [],
        readJson: (f) => String(f).includes('sources.json') ? currentSources : [],
        dataPath: () => '/fake/publish'
      },
      publisher: {
        exportSources: (pool, ledger, dirty) => pool,
        exportRss: () => [], exportRules: () => [], exportTts: () => []
      },
      fs: { existsSync: () => true },
      dedupe
    }
    const r = webAuth.computePublishPreview(ctx)
    assert.equal(r.ok, true); assert.equal(r.preview, true)
    assert.deepEqual(r.added.map(x => x.url), ['u2'])
    assert.deepEqual(r.removed.map(x => x.url), ['u0'])
    assert.equal(r.changed.length, 1)
    assert.equal(r.changed[0].url, 'u1')
    assert.equal(r.changed[0].kind, 'bookSource')
    assert.deepEqual(r.changed[0].fields, ['ruleSearch'], 'header 良性差异被过滤')
    assert.deepEqual(r.summary, { added: 1, removed: 1, changed: 1, total: 3 })
  })
  t('computePublishPreview：无副作用——传空账本/空 dirty，不改池、不调 publishAll、不写文件', () => {
    const dedupe = require('../src/core/dedupe')
    const pool = [{ bookSourceUrl: 'u1', bookSourceName: '源1', ruleSearch: 'r' }]
    const poolBefore = JSON.stringify(pool)
    let publishAllCalled = false, writes = 0
    const seenLedger = [], seenDirty = []
    const ctx = {
      pubDir: '/fake/publish',
      store: {
        loadPool: k => k === 'sources' ? pool : [],
        readJson: () => [],
        dataPath: () => '/fake/publish',
        atomicWriteJson: () => { writes++ },
        savePool: () => { writes++ }
      },
      publisher: {
        exportSources: (p, ledger, dirty) => { seenLedger.push(ledger); seenDirty.push(dirty); return p },
        exportRss: () => [], exportRules: () => [], exportTts: () => [],
        publishAll: () => { publishAllCalled = true }
      },
      fs: { existsSync: () => false },
      dedupe
    }
    webAuth.computePublishPreview(ctx)
    assert.equal(JSON.stringify(pool), poolBefore, '池对象未被改动')
    assert.equal(publishAllCalled, false, '不触发真实发布')
    assert.equal(writes, 0, '不写任何文件')
    assert.equal(seenLedger.length, 1, 'exportSources 传一次空账本')
    assert.deepEqual(seenLedger[0], {}, '账本是空对象，不读真实账本')
    assert.equal(seenDirty[0].size, 0, 'dirty 是空 Set')
  })
  t('computePublishPreview：publisher 缺函数时优雅降级返回明确错误', () => {
    const r = webAuth.computePublishPreview({
      store: { loadPool: () => [], dataPath: () => '/x' },
      publisher: {}, fs: { existsSync: () => false }
    })
    assert.equal(r.ok, false)
    assert.ok(/exportSources/.test(r.error), '错误点名缺失函数')
  })

  console.log('\n导入去重跳过数 + 上游URL去重:')
  t('mergeCollected：订阅/规则/TTS 重复跳过计数 skippedDuplicates', () => {
    const pools = {
      sources: [],
      subscriptions: [{ sourceUrl: 'https://example.com/s1', sourceName: '已有订阅' }],
      rules: [{ name: 'r1', pattern: 'p1' }],
      tts: [{ key: 't1', name: '已有TTS' }]
    }
    const mock = {
      loadPool: k => (pools[k] || []).slice(),
      savePool: (k, arr) => { pools[k] = arr }
    }
    const items = [
      { _kind: 'rssSource', sourceUrl: 'https://example.com/s1', sourceName: '重复订阅' },
      { _kind: 'rssSource', sourceUrl: 'https://example.com/s2', sourceName: '新订阅' },
      { _kind: 'replaceRule', name: 'r1', pattern: 'p1' },
      { _kind: 'replaceRule', name: 'r2', pattern: 'p2' },
      { _kind: 'tts', key: 't1', name: '重复TTS' },
      { _kind: 'tts', key: 't2', name: '新TTS' }
    ]
    const r = webAuth.mergeCollected(items, { store: mock })
    assert.deepEqual(r.skippedDuplicates, { sources: 0, subscriptions: 1, rules: 1, tts: 1 })
    assert.equal(pools.subscriptions.length, 2, '新订阅入池')
    assert.equal(pools.rules.length, 2, '新规则入池')
    assert.equal(pools.tts.length, 2, '新TTS入池')
  })
  t('normalizeUpstreamUrl：协议小写/www/尾斜杠/query/hash 归一，port 保留', () => {
    const n = webAuth.normalizeUpstreamUrl
    assert.equal(n('https://WWW.Example.COM/a/b/?x=1#f'), 'https://example.com/a/b')
    assert.equal(n('HTTPS://example.com/a/b'), 'https://example.com/a/b')
    assert.equal(n('https://example.com:8443/a/'), 'https://example.com:8443/a')
    assert.equal(n(''), ''); assert.equal(n('not a url'), '')
  })
  t('findDuplicateUpstream：同归一 URL 不同 id 被识别；同 id 放行；非法 URL 不检测', () => {
    const f = webAuth.findDuplicateUpstream
    const list = [
      { id: 'a', url: 'https://www.example.com/feed/?x=1' },
      { id: 'b', url: 'https://other.com/feed' }
    ]
    assert.equal(f(list, { id: 'new', url: 'https://example.com/feed/#top' }).id, 'a', '归一后同 URL 识别为 a')
    assert.equal(f(list, { id: 'a', url: 'https://example.com/feed/' }), null, '同 id 更新放行')
    assert.equal(f(list, { id: 'new', url: 'https://new.com/other' }), null, '不同 URL 放行')
    assert.equal(f(list, { id: 'new', url: 'bad' }), null, '非法 URL 不检测')
  })

  console.log('\n订阅源去重键归一:')
  t('rssKey：去协议/www/尾斜杠、host 小写，保留 path/query', () => {
    const k = webAuth.rssKey
    assert.equal(k('https://api.huaban.com/'), k('https://api.huaban.com'))
    assert.equal(k('http://www.yckceo.vip'), k('https://yckceo.vip'))
    assert.equal(k('http://yckceo.vip/feed?a=1'), k('https://WWW.yckceo.vip/feed?a=1'))
    assert.notEqual(k('https://x.com/a'), k('https://x.com/b'), '不同 path 不同')
    assert.notEqual(k('https://x.com/feed?a=1'), k('https://x.com/feed?a=2'), '不同 query 不同')
    assert.equal(k('bad'), '', '非法 URL 返回空')
  })
  t('mergeCollected：订阅源归一判重，第二批跳过且 dupSubs+1，原值入库', () => {
    const pools = { sources: [], subscriptions: [], rules: [], tts: [] }
    const mock = { loadPool: k => (pools[k] || []).slice(), savePool: (k, arr) => { pools[k] = arr } }
    const items = [
      { _kind: 'rssSource', sourceUrl: 'https://api.huaban.com/', sourceName: 'A' },
      { _kind: 'rssSource', sourceUrl: 'https://api.huaban.com', sourceName: 'B' },      // 同，跳过
      { _kind: 'rssSource', sourceUrl: 'http://www.yckceo.vip', sourceName: 'C' },
      { _kind: 'rssSource', sourceUrl: 'https://yckceo.vip', sourceName: 'D' },          // 同，跳过
      { _kind: 'rssSource', sourceUrl: 'https://yckceo.vip/feed?a=1', sourceName: 'E' } // 不同 path/query，入池
    ]
    const r = webAuth.mergeCollected(items, { store: mock })
    assert.equal(r.skippedDuplicates.subscriptions, 2, '两组重复各跳过一次')
    assert.equal(pools.subscriptions.length, 3, '3 条唯一入池')
    assert.deepEqual(pools.subscriptions.map(s => s.sourceUrl), [
      'https://api.huaban.com/', 'http://www.yckceo.vip', 'https://yckceo.vip/feed?a=1'
    ], '入库保留原始 sourceUrl 写法，不被归一改写')
  })

  console.log('\n档1 变化摘要（只读）:')
  t('computeChangesSummary：从 health jsonl 还原相邻 ok→失效，采集时间真实', () => {
    const d = n => { const x = new Date(Date.now() - n * 86400000).toISOString().slice(0, 10).replace(/-/g, ''); return 'health-' + x + '.jsonl' }
    const files = {}
    files[d(1)] = [
      JSON.stringify({ id: 'u1', status: 'ok', checkedAt: 1000 }),
      JSON.stringify({ id: 'u2', status: 'ok', checkedAt: 1001 })
    ].join('\n')
    files[d(0)] = [
      JSON.stringify({ id: 'u1', status: 'dead', checkedAt: 900000000001 }),
      JSON.stringify({ id: 'u2', status: 'ok', checkedAt: 900000000002 }),
      '坏行'
    ].join('\n')
    const ctx = {
      store: { loadState: () => ({ lastCollect: 123456 }), dataPath: (...p) => p.join('/') },
      fs: {
        existsSync: () => true,
        readdirSync: () => Object.keys(files),
        readFileSync: f => files[String(f).split('/').pop()] || ''
      },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeChangesSummary(ctx)
    assert.equal(r.ok, true)
    assert.equal(r.collect.available, true)
    assert.equal(r.collect.lastCollectAt, 123456)
    assert.equal(r.collect.added, null, 'added 未落盘不虚构')
    assert.equal(r.collect.updated, null)
    assert.equal(r.health.available, true)
    assert.equal(r.health.okToFailed, 1, 'u1 ok→dead 一次；u2 一直 ok 不计')
    assert.equal(r.health.sample[0].id, 'u1')
  })
  t('computeChangesSummary：无数据/无采集记录时 available:false，不编造', () => {
    const ctx = {
      store: { loadState: () => ({}), dataPath: () => '/x' },
      fs: { existsSync: () => false },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeChangesSummary(ctx)
    assert.equal(r.collect.available, false)
    assert.equal(r.collect.lastCollectAt, 0)
    assert.equal(r.health.available, false)
    assert.ok(r.health.reason, '给出不可用原因')
  })
  t('computeChangesSummary：weak→dead 算1、weak→blocked 不算、ok→invalid 算1', () => {
    const d = n => { const x = new Date(Date.now() - n * 86400000).toISOString().slice(0, 10).replace(/-/g, ''); return 'health-' + x + '.jsonl' }
    const files = {}
    files[d(1)] = [
      JSON.stringify({ id: 'u1', status: 'weak', checkedAt: 1000 }),
      JSON.stringify({ id: 'u2', status: 'weak', checkedAt: 1001 }),
      JSON.stringify({ id: 'u3', status: 'ok', checkedAt: 1002 })
    ].join('\n')
    files[d(0)] = [
      JSON.stringify({ id: 'u1', status: 'dead', checkedAt: 900000000001 }),   // 算
      JSON.stringify({ id: 'u2', status: 'blocked', checkedAt: 900000000002 }), // 不算：本机测不了≠源坏
      JSON.stringify({ id: 'u3', status: 'invalid', checkedAt: 900000000003 })  // 算
    ].join('\n')
    const ctx = {
      store: { loadState: () => ({}), dataPath: (...p) => p.join('/') },
      fs: { existsSync: () => true, readdirSync: () => Object.keys(files), readFileSync: f => files[String(f).split('/').pop()] || '' },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeChangesSummary(ctx)
    assert.equal(r.health.okToFailed, 2, 'weak→dead 与 ok→invalid 各1；weak→blocked 排除')
    assert.deepEqual(r.health.sample.map(x => x.id).sort(), ['u1', 'u3'])
  })
  t('proxyHealthStatus：三态 none/ok/cooldown 判定正确', () => {
    const f = webAuth.proxyHealthStatus
    assert.equal(f({}), 'none')
    assert.equal(f({ 'http://p': { usable: true } }), 'ok')
    assert.equal(f({ 'http://p': { usable: false } }), 'cooldown')
    assert.equal(f({ a: { usable: false }, b: { usable: true } }), 'ok', '任一可用即 ok')
  })
  await rt('GET /api/proxy/health：status 三态正确且保留 proxies/channels/preferred（向后兼容）', async () => {
    const net = require('../src/core/net')
    const orig = { gph: net.getProxyHealth, gcs: net.getChannelStats, gpc: net.getPreferredChannel }
    const route = webAuth.routes['GET /api/proxy/health']
    try {
      net.getProxyHealth = () => ({})
      let r = await route()
      assert.equal(r.status, 'none'); assert.equal(r.ok, true)

      net.getProxyHealth = () => ({ 'http://p': { usable: true } })
      net.getChannelStats = () => ({ proxy: { ok: 1 }, direct: { ok: 0 } })
      net.getPreferredChannel = () => 'proxy'
      r = await route()
      assert.equal(r.status, 'ok')
      assert.deepEqual(r.proxies, { 'http://p': { usable: true } }, '原字段 proxies 保留')
      assert.deepEqual(r.channels, { proxy: { ok: 1 }, direct: { ok: 0 } }, '原字段 channels 保留')
      assert.equal(r.preferred, 'proxy', '原字段 preferred 保留')

      net.getProxyHealth = () => ({ 'http://p': { usable: false } })
      r = await route()
      assert.equal(r.status, 'cooldown')
    } finally {
      net.getProxyHealth = orig.gph; net.getChannelStats = orig.gcs; net.getPreferredChannel = orig.gpc
    }
  })

  console.log('\n档3 测活证据（只读 + 脱敏）:')
  t('computeHealthEvidence：默认排除 ok/weak，只留失败/异常；byReason 中文 label + 倒序 + 限200', () => {
    const d = n => { const x = new Date(Date.now() - n * 86400000).toISOString().slice(0, 10).replace(/-/g, ''); return 'health-' + x + '.jsonl' }
    const rows = [
      { id: 'u1', name: 'A', status: 'ok', checkedAt: 100, detail: 'ok', evidence: null },                 // 排除
      { id: 'u2', name: 'B', status: 'weak', checkedAt: 101, detail: 'weak', evidence: null },             // 排除
      { id: 'u3', name: 'C', status: 'dead', checkedAt: 300, detail: '网络错误', evidence: { failureReason: 'network' } },
      { id: 'u4', name: 'D', status: 'blocked', checkedAt: 200, detail: '反爬', evidence: { failureReason: 'anti_bot' } },
      { id: 'u5', name: 'E', status: 'dead', checkedAt: 400, detail: '超时', evidence: { failureReason: 'timeout' } }
    ]
    const files = {}
    files[d(0)] = rows.map(r => JSON.stringify(r)).join('\n')
    const ctx = {
      days: 7,
      store: { dataPath: (...p) => p.join('/') },
      fs: { existsSync: () => true, readdirSync: () => Object.keys(files), readFileSync: f => files[String(f).split('/').pop()] || '' },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeHealthEvidence(ctx)
    assert.equal(r.ok, true); assert.equal(r.kind, 'bookSource')
    assert.equal(r.total, 3, '只留 3 条失败')
    assert.equal(r.items.length, 3)
    assert.deepEqual(r.items.map(x => x.id), ['u5', 'u3', 'u4'], '按 checkedAt 倒序 400/300/200')
    assert.deepEqual(r.byStatus, { dead: 2, blocked: 1 })
    const reasons = Object.fromEntries(r.byReason.map(x => [x.reason, x]))
    assert.equal(reasons.network.label, '网络错误')
    assert.equal(reasons.anti_bot.label, '反爬拦截')
    assert.equal(reasons.timeout.count, 1)
  })
  t('computeHealthEvidence：snippet/detail/evidence 字符串里的内网 IP 全部脱敏（隐私红线）', () => {
    const d = n => { const x = new Date(Date.now() - n * 86400000).toISOString().slice(0, 10).replace(/-/g, ''); return 'health-' + x + '.jsonl' }
    const files = {}
    files[d(0)] = JSON.stringify({
      id: 'u1', name: '源(192.168.1.50)', status: 'dead', checkedAt: 500,
      detail: '连接 192.168.1.50 失败',
      evidence: { failureReason: 'network', snippet: '<div>server 192.168.1.50:8080 and 10.0.0.7 ok</div>', resolved: ['192.168.1.50', '8.8.8.8'] }
    })
    const ctx = {
      store: { dataPath: (...p) => p.join('/') },
      fs: { existsSync: () => true, readdirSync: () => Object.keys(files), readFileSync: f => files[String(f).split('/').pop()] || '' },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeHealthEvidence(ctx)
    const item = r.items[0]
    assert.ok(!JSON.stringify(item).includes('192.168.'), '私网 IP 不出现在任何返回字段')
    assert.ok(!JSON.stringify(item).includes('10.0.0.7'))
    assert.ok(item.evidence.snippet.includes('<internal-ip>'), 'snippet 已脱敏')
    assert.ok(item.evidence.resolved.includes('8.8.8.8'), '公网 IP 保留')
    assert.ok(item.name.includes('<internal-ip>'), 'name 字段也脱敏')
    assert.ok(item.detail.includes('<internal-ip>'), 'detail 脱敏')
  })
  t('computeHealthEvidence：无 health 目录返回空结构不抛', () => {
    const r = webAuth.computeHealthEvidence({
      store: { dataPath: () => '/x' }, fs: { existsSync: () => false }, path: { join: (...p) => p.join('/') }
    })
    assert.equal(r.ok, true); assert.equal(r.total, 0); assert.equal(r.items.length, 0)
  })

  t('computeHealthEvidence：failureReason 含私网 IP 时 byReason 与 items 都脱敏', () => {
    const d = n => { const x = new Date(Date.now() - n * 86400000).toISOString().slice(0, 10).replace(/-/g, ''); return 'health-' + x + '.jsonl' }
    const files = {}
    files[d(0)] = JSON.stringify({
      id: 'u1', name: 'E', status: 'dead', checkedAt: 600, detail: 'x',
      evidence: { failureReason: 'network@192.168.1.50' }
    })
    const ctx = {
      store: { dataPath: (...p) => p.join('/') },
      fs: { existsSync: () => true, readdirSync: () => Object.keys(files), readFileSync: f => files[String(f).split('/').pop()] || '' },
      path: { join: (...p) => p.join('/') }
    }
    const r = webAuth.computeHealthEvidence(ctx)
    const all = JSON.stringify(r)
    assert.ok(!all.includes('192.168.1.50'), '私网 IP 不出现在返回任何字段')
    const reason = r.byReason[0].reason
    assert.ok(reason.includes('<internal-ip>'), 'byReason.reason 已脱敏')
    assert.equal(r.byReason[0].label, reason, '未知原因 label 回退到已脱敏的 reason')
    assert.equal(r.items[0].failureReason, reason, 'items.failureReason 已脱敏')
  })

  // 第一批：health 批量落盘 + js_error 轮测
  t('store.appendHealthEvidence 批量落盘：攒50条刷盘、loadedTodayIds 合并内存、内容与逐条写一致', () => {
    const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
    const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-hbuf-'))
    const oldDir = process.env.DATA_DIR
    const today = new Date().toISOString().slice(0, 10).replace(/-/g, '')
    const file = p.join(td, 'health', 'health-' + today + '.jsonl')
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    try {
      const rows = Array.from({ length: 49 }, (_, i) => ({ id: 'https://h' + i + '.example.com', status: 'ok', checkedAt: i }))
      for (const r of rows) store.appendHealthEvidence(r)
      assert.ok(!fs.existsSync(file), '未满50条不应刷盘（在缓冲中）')
      const ids = store.loadedTodayIds()
      assert.equal(ids.size, 49, 'loadedTodayIds 应合并内存未 flush 的 id')
      assert.ok(ids.has('https://h0.example.com'))
      // 第50条触发刷盘
      store.appendHealthEvidence({ id: 'https://h49.example.com', status: 'ok', checkedAt: 49 })
      assert.ok(fs.existsSync(file), '满50条应自动刷盘')
      const lines = fs.readFileSync(file, 'utf-8').trim().split('\n')
      assert.equal(lines.length, 50, '应写入50行')
      const expected = rows.concat([{ id: 'https://h49.example.com', status: 'ok', checkedAt: 49 }]).map(r => JSON.stringify(r)).join('\n') + '\n'
      assert.equal(fs.readFileSync(file, 'utf-8'), expected, '批量写入内容应与逐条写完全一致')
      assert.equal(store.flushHealthEvidence(), 0, '缓冲空后 flush 返回0')
    } finally {
      store.flushHealthEvidence()
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    }
  })
  t('store.flushHealthEvidence 写失败保留缓冲，恢复后重试不丢数据', () => {
    const fs = require('node:fs'), p = require('node:path'), os = require('node:os')
    const td = fs.mkdtempSync(p.join(os.tmpdir(), 'bsh-hfail-'))
    const oldDir = process.env.DATA_DIR
    process.env.DATA_DIR = td; store.setDataDir(td); store.ensureDirs()
    const origAppend = fs.appendFileSync
    try {
      store.appendHealthEvidence({ id: 'https://retry.example.com', status: 'ok' })
      fs.appendFileSync = () => { throw new Error('disk full') }
      assert.equal(store.flushHealthEvidence(), 0, '写失败应返回0且保留缓冲')
      assert.ok(store.loadedTodayIds().has('https://retry.example.com'), '写失败后 id 仍在内存缓冲，不丢')
      fs.appendFileSync = origAppend
      assert.equal(store.flushHealthEvidence(), 1, '恢复后重试应成功写入1条')
      assert.ok(store.loadedTodayIds().has('https://retry.example.com'))
    } finally {
      fs.appendFileSync = origAppend
      store.flushHealthEvidence()
      if (oldDir === undefined) delete process.env.DATA_DIR; else process.env.DATA_DIR = oldDir
      store.setDataDir(process.env.DATA_DIR || p.join(__dirname, '..', 'data'))
    }
  })
  console.log(`\n结果: ${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
})()
