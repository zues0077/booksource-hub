'use strict'
/**
 * 分面分类（facets）：把书源从"混装字段"拆成正交的面，并加"站点归属"把同站多源聚成组。
 *
 * 设计原则（见 docs/同域异规则去重判定依据.md）：
 * - 每个面各管一件事，取值受控，单值面互斥、多值面去重。
 * - 自动推断带 confidence / source；人工 _meta.manual 永远优先。
 * - 不侵入书源规则本体；结果写入 _meta.facets，发布导出时剔除。
 * - 状态（health/质量/停用）不在此模块——那是治理域。
 */

/** 内容形态：对齐 legado BookSourceType 0文本/1音频/2图片/3文件/4视频 */
const CONTENT_KIND = {
  0: 'text', 1: 'audio', 2: 'comic', 3: 'file', 4: 'video',
  text: 'text', audio: 'audio', comic: 'comic', image: 'comic', 漫画: 'comic', 漫畫: 'comic',
  有声: 'audio', 听书: 'audio', video: 'video', 视频: 'video', file: 'file', 文件: 'file'
}
const KIND_LABEL = { text: '文本', audio: '有声', comic: '漫画/图片', video: '视频', file: '文件', unknown: '未知' }
const VALID_KINDS = ['text', 'audio', 'comic', 'video', 'file', 'unknown']
const VALID_AUDS = ['general', 'female', 'liubei', 'unknown']
const VALID_ACCESS = ['free', 'login', 'vip', 'unknown']
const VALID_PURPOSE = ['reading', 'search', 'tts', 'export']
const VALID_SURFACE = ['web', 'desktop', 'mobile', 'app-api', 'fusion']

/** 目标 APP（规则方言）：与内容形态正交——"漫画"是内容，不是"异次元图源APP" */
const VALID_APP = ['legado', 'legado-js', 'xiangse', 'qread', 'yiciyuan', 'ifreetime', 'legado-compatible', 'other', 'unknown']
const APP_LABEL = {
  legado: '阅读(Legado)', 'legado-js': '阅读-JS源', xiangse: '香色闺阁', qread: '轻阅读QRead',
  yiciyuan: '异次元图源', ifreetime: '爱阅书香', 'legado-compatible': 'Legado兼容(未验证)',
  other: '其它', unknown: '未知'
}

/**
 * 别名表：旧 tags / group 里的自由词 → 受控面。
 * 命中别名的词不再留在 freeTags（SKOS altLabel 归并）。
 */
const ALIAS = {
  // 内容形态
  '漫画': ['contentKind', 'comic'], '漫畫': ['contentKind', 'comic'], 'comic': ['contentKind', 'comic'],
  '图片': ['contentKind', 'comic'], '图源': ['contentKind', 'comic'],
  '有声': ['contentKind', 'audio'], '听书': ['contentKind', 'audio'], 'audio': ['contentKind', 'audio'],
  '视频': ['contentKind', 'video'], '影视': ['contentKind', 'video'],
  '文件': ['contentKind', 'file'], '网盘': ['contentKind', 'file'],
  // 受众
  '成人': ['audience', 'liubei'], '刘备': ['audience', 'liubei'], 'r18': ['audience', 'liubei'],
  '女频': ['audience', 'female'], '言情': ['audience', 'female'],
  // 获取方式
  '免费': ['access', 'free'], 'free': ['access', 'free'],
  '登录': ['access', 'login'], '需登录': ['access', 'login'],
  'vip': ['access', 'vip'], '会员': ['access', 'vip']
}

/** 取原始 host（保留 m./wap./mobile. 前缀），供手机端识别用；去协议/路径/查询/锚点/端口/大小写 */
function hostRaw(source) {
  let u = String((source && (source.bookSourceUrl || source.sourceUrl)) || '')
  u = u.split(/[\r\n]/)[0].trim()
  const m = u.match(/^(?:https?:\/\/)?([^/?#]+)/i)
  if (!m) return ''
  return m[1].toLowerCase().replace(/:[0-9]+$/, '')
}

/** 归一化站点键：去协议/www/端口/尾斜杠/大小写，并把 m./wap./mobile. 移动版并到主域；多行 URL 取第一行 */
function siteKey(source) {
  let host = hostRaw(source)
  if (!host) return ''
  host = host.replace(/^www\./, '').replace(/^(?:m|wap|mobile)\./, '')
  return host
}

/** 带前缀 URL 归一（m./wap./mobile.），仅用于分组提示，不改 siteKey 主键 */
function hostHint(host) {
  if (/^(m|wap|mobile)\./.test(host)) return 'mobile'
  if (/^(www\.)?[^.]+\./.test(host)) return 'web'
  return ''
}

/** 收集用于推断的文本（name/group/comment/url/规则），全转小写 */
function evidenceText(s) {
  return [
    s && s.bookSourceName, s && s.bookSourceGroup, s && s.bookSourceComment,
    s && s.bookSourceUrl, s && s.searchUrl, s && s.exploreUrl,
    s && s.ruleSearch && JSON.stringify(s.ruleSearch),
    s && s.ruleContent && JSON.stringify(s.ruleContent),
    s && s._meta && s._meta.originNote
  ].filter(Boolean).join(' ').toLowerCase()
}

/** 内容形态推断：显式 type 优先 → group/name 关键词 → 规则返回形态 → 兜底 text */
function inferContentKind(s, ev) {
  const t = s && s.bookSourceType
  if (t !== undefined && t !== null && String(t) !== '' && CONTENT_KIND[t]) {
    return { value: CONTENT_KIND[t], confidence: 'high', source: 'bookSourceType' }
  }
  const group = String((s && s.bookSourceGroup) || '')
  const strong = /视频|影视|短剧|audio\/mpeg|m3u8|mp3/.test(group + ' ' + ev)
  if (/漫画|漫畫|comic|图源|图片/.test(group + ' ' + ev)) return { value: 'comic', confidence: 'medium', source: 'keyword' }
  if (/有声|听书|聽書|audio|朗读|tts|mp3/.test(group + ' ' + ev)) return { value: 'audio', confidence: 'medium', source: 'keyword' }
  if (strong && /视频|影视|短剧|m3u8/.test(group + ' ' + ev)) return { value: 'video', confidence: 'medium', source: 'keyword' }
  if (/网盘|直链|下载|file/.test(group + ' ' + ev)) return { value: 'file', confidence: 'low', source: 'keyword' }
  // 规则返回形态（弱信号）
  const rc = String((s && s.ruleContent && JSON.stringify(s.ruleContent)) || '')
  if (/<img|chapter_img|images\[\*\]/.test(rc)) return { value: 'comic', confidence: 'low', source: 'ruleContent' }
  if (/\.mp3|\.m3u8|audio\/mpeg|cdns/.test(rc)) return { value: 'audio', confidence: 'low', source: 'ruleContent' }
  return { value: 'text', confidence: 'low', source: 'default' }
}

/** 访问端/形态推断（弱面，默认不猜 web） */
function inferSurface(s, ev) {
  const out = []
  const add = (v, c, src) => { if (!out.some(x => x.value === v)) out.push({ value: v, confidence: c, source: src }) }
  const group = String((s && s.bookSourceGroup) || '')
  const u = String((s && s.bookSourceUrl) || '')
  // 融合/多服务器：URL 多行或关键词
  if (/\n/.test(u) || /融合|聚合|多线路|备用线路/.test(group + ' ' + ev)) add('fusion', 'high', 'url/group')
  // 客户端标识
  if (/\/app\/|\/api\/|\/v\d+\//.test(ev) || /客户端|接口|开放接口/.test(group + ' ' + ev)) add('app-api', 'medium', 'path/keyword')
  // 手机端：host 用原始前缀（siteKey 已去 m.，这里必须看原始 host）
  if (/手机|wap|mobile|iphone|ipad|android|移动端/.test(group + ' ' + ev) || hostHint(hostRaw(s)) === 'mobile') add('mobile', 'medium', 'ua/host/keyword')
  // 电脑端
  if (/电脑版|pc版|\bpc\b|桌面/.test(group + ' ' + ev)) add('desktop', 'medium', 'keyword')
  // 普通网页（弱，仅当没有任何其它信号）
  if (!out.length && /^https?:\/\//.test(u)) add('web', 'low', 'default')
  return out
}

/** 获取方式（多选，弱面） */
function inferAccess(s, ev) {
  const out = []
  const add = (v, c) => { if (!out.some(x => x.value === v)) out.push({ value: v, confidence: c, source: 'keyword' }) }
  if (/免费|free/.test(ev)) add('free', 'medium')
  if (/需登录|登录后|login/.test(ev)) add('login', 'medium')
  if (/vip|会员|付费/.test(ev)) add('vip', 'medium')
  return out
}

/** 用途（多选）：从字段名/规则形态推断 */
function inferPurpose(s, ev) {
  const out = []
  const add = (v, c) => { if (!out.some(x => x.value === v)) out.push({ value: v, confidence: c, source: 'rule' }) }
  if (/tts|朗读|语音合成|有声/.test(ev)) add('tts', 'medium')
  if (!s || !s.searchUrl || String(s.searchUrl).trim() === '') add('export', 'medium') // 无搜索入口：多为发现/导出型
  else add('search', 'low')
  add('reading', 'low')
  return out
}

/**
 * 目标 APP / 规则方言推断（与内容形态正交，互不推断）。
 * 返回 { value, confidence, evidence[] }。结构信号 > 专有函数 > 来源URL > 兜底。
 */
function inferAppFamily(s) {
  const src = s || {}
  const ev = evidenceText(src) // 已含 name/group/comment/url/ruleSearch/ruleContent
  const has = k => Object.prototype.hasOwnProperty.call(src, k)
  const meta = src._meta || {}
  // 已有明确值（人工或采集写入）直接用
  if (meta.targetApp && VALID_APP.includes(meta.targetApp)) {
    return { value: meta.targetApp, confidence: 'high', evidence: ['meta.targetApp'] }
  }
  // P0 结构：异次元图源（扁平 ruleXxx / 中文 type / enable）
  if (has('ruleSearchUrl') || has('ruleChapterList') || has('ruleBookContent') ||
      has('ruleFindUrl') || has('ruleSearchNoteUrl') ||
      (typeof src.bookSourceType === 'string' && /漫画|图/.test(src.bookSourceType)) || has('enable')) {
    return { value: 'yiciyuan', confidence: 'high', evidence: ['flat-ruleXxx-or-cn-type'] }
  }
  // P0 结构：香色（顶层是 站点名→对象 map，含 sourceUrl+sourceType 字符串 或 searchBook/bookDetail）
  if ((has('sourceType') && /^(text|comic|audio|video)$/.test(String(src.sourceType))) ||
      has('searchBook') || has('bookDetail') || has('chapterContent') || has('miniAppVersion')) {
    return { value: 'xiangse', confidence: 'high', evidence: ['sourceType-or-xsgg-keys'] }
  }
  // P0 结构：Legado 纯 JS 单文件源（顶层 mainJs 且无标准 rule 对象）
  if (has('mainJs') && !has('ruleSearch') && !has('ruleToc')) {
    return { value: 'legado-js', confidence: 'high', evidence: ['mainJs-only'] }
  }
  // P1 专有函数：QRead
  if (/java\.qread\(|getWebViewUANEW|getusePhone|headusePhone|postusePhone|usePhone|startBrowserDp|"type"\s*:\s*"qread"/i.test(ev)) {
    return { value: 'qread', confidence: 'high', evidence: ['qread-only-js-api'] }
  }
  // P1 结构：标准 Legado（bookSourceUrl + 规则字段 + 整数 type 或直接有 rule）
  if (has('bookSourceUrl') && (has('ruleSearch') || has('ruleToc') || has('ruleContent'))) {
    return { value: 'legado', confidence: 'high', evidence: ['fields:bookSourceUrl+ruleXxx'] }
  }
  // P2 来源 URL 线索
  const u = String(src.bookSourceUrl || meta.source || '')
  if (/\.xbs($|\?)|sources\/xsreader|xiangse/i.test(u)) return { value: 'xiangse', confidence: 'medium', evidence: ['url:xbs/xsreader'] }
  if (/qread|autobcb\/read/i.test(u)) return { value: 'qread', confidence: 'medium', evidence: ['url:qread'] }
  if (/yiciyuan|异次元/i.test(u)) return { value: 'yiciyuan', confidence: 'medium', evidence: ['url:yiciyuan'] }
  if (/sources\/legado|legado:\/\/import/i.test(u)) return { value: 'legado', confidence: 'medium', evidence: ['url:legado'] }
  // P3 名称/分组提示（低置信，仅提示不强制）
  if (/异次元/.test(ev)) return { value: 'yiciyuan', confidence: 'low', evidence: ['text:异次元'] }
  if (/香色|xsgg/.test(ev)) return { value: 'xiangse', confidence: 'low', evidence: ['text:香色'] }
  if (/轻阅读|qread/.test(ev)) return { value: 'qread', confidence: 'low', evidence: ['text:qread'] }
  if (/爱阅书香|\.ibs/.test(ev)) return { value: 'ifreetime', confidence: 'low', evidence: ['text:ifreetime'] }
  // 兜底：有书源基本骨架但无强信号 → legado-compatible；完全空 → unknown
  if (has('bookSourceUrl')) return { value: 'legado-compatible', confidence: 'low', evidence: ['basic-shape-no-signal'] }
  return { value: 'unknown', confidence: 'low', evidence: ['no-signal'] }
}

/** 从旧 tags 归并出各面值 + 剩余 freeTags */
function migrateTags(tags) {
  const out = { contentKind: null, audience: null, access: [], freeTags: [] }
  for (const tag0 of Array.isArray(tags) ? tags : []) {
    const tag = String(tag0).trim()
    const alias = ALIAS[tag.toLowerCase()] || ALIAS[tag]
    if (!alias) { if (tag && !out.freeTags.includes(tag)) out.freeTags.push(tag); continue }
    const [face, value] = alias
    if (face === 'contentKind') out.contentKind = value
    else if (face === 'audience') out.audience = value
    else if (face === 'access' && !out.access.includes(value)) out.access.push(value)
  }
  return out
}

/**
 * 推断一条源的全部面。
 * 人工值（_meta.manual 里的同名字段）覆盖自动值。
 */
function inferFacets(source) {
  const s = source || {}
  const ev = evidenceText(s)
  const meta = s._meta || {}
  const manual = meta.manual || {}
  const kind = inferContentKind(s, ev)
  const surface = inferSurface(s, ev)
  const access = inferAccess(s, ev)
  const purpose = inferPurpose(s, ev)
  const app = inferAppFamily(s)
  const migrated = migrateTags(meta.tags || [])
  const manualFacets = manual.facets || {}

  // 人工覆盖：manual.facets.contentKind / audience / surface[] / access[] / appFamily 等
  const contentKind = manualFacets.contentKind || migrated.contentKind || kind.value
  const audience = manual.audience || manualFacets.audience || migrated.audience || meta.audience || 'general'
  const accessVals = (manualFacets.access && manualFacets.access.slice()) || (access.length ? access.map(x => x.value) : migrated.access)
  const surfaceVals = (manualFacets.surface && manualFacets.surface.slice()) || surface.map(x => x.value)
  const purposeVals = (manualFacets.purpose && manualFacets.purpose.slice()) || purpose.map(x => x.value)
  const appFamily = manualFacets.appFamily || app.value

  return {
    siteKey: siteKey(s),
    appFamily: VALID_APP.includes(appFamily) ? appFamily : 'unknown',
    contentKind: VALID_KINDS.includes(contentKind) ? contentKind : 'unknown',
    audience: VALID_AUDS.includes(audience) ? audience : 'general',
    access: accessVals.filter(v => VALID_ACCESS.includes(v)),
    purpose: purposeVals.filter(v => VALID_PURPOSE.includes(v)),
    surface: surfaceVals.filter(v => VALID_SURFACE.includes(v)),
    freeTags: migrated.freeTags,
    confidence: {
      contentKind: kind.confidence,
      surface: surface.length ? 'medium' : 'low',
      access: access.length ? 'medium' : 'low',
      purpose: 'low',
      appFamily: app.confidence
    },
    provenance: {
      contentKind: kind.source,
      surface: surface.length ? surface[0].source : '',
      appFamily: app.evidence,
      manual: Object.keys(manualFacets).length > 0 || !!manual.audience
    }
  }
}

/** 与去重 key 同构的 facet 主键（便于关联报告） */
function facetKey(source) {
  return siteKey(source) + '\u0000' + inferFacets(source).contentKind
}

/** 按站点聚合：返回 [{ siteKey, count, items:[{url,name,facets}] }] */
function groupBySite(sources) {
  const by = new Map()
  for (const s of Array.isArray(sources) ? sources : []) {
    const k = siteKey(s)
    if (!k) continue
    if (!by.has(k)) by.set(k, [])
    by.get(k).push(s)
  }
  return Array.from(by.entries())
    .map(([site, items]) => ({
      siteKey: site,
      count: items.length,
      items: items.map(s => ({
        url: s.bookSourceUrl || s.sourceUrl || '',
        name: s.bookSourceName || '',
        facets: inferFacets(s)
      }))
    }))
    .sort((a, b) => b.count - a.count || a.siteKey.localeCompare(b.siteKey))
}

/** 统计各面分布 + 交叉表（供校验推断是否跑偏） */
function summary(sources) {
  const list = Array.isArray(sources) ? sources : []
  const byKind = {}, byAudience = {}, bySurface = {}, bySite = {}, byApp = {}
  for (const s of list) {
    const f = inferFacets(s)
    byKind[f.contentKind] = (byKind[f.contentKind] || 0) + 1
    byAudience[f.audience] = (byAudience[f.audience] || 0) + 1
    byApp[f.appFamily] = (byApp[f.appFamily] || 0) + 1
    for (const v of f.surface) bySurface[v] = (bySurface[v] || 0) + 1
    if (f.siteKey) bySite[f.siteKey] = (bySite[f.siteKey] || 0) + 1
  }
  const multiSite = Object.entries(bySite).filter(([, n]) => n > 1)
  return {
    total: list.length,
    byContentKind: byKind,
    byAudience: byAudience,
    bySurface: bySurface,
    byAppFamily: byApp,
    siteCount: Object.keys(bySite).length,
    multiSourceSites: multiSite.length,
    multiSourceItems: multiSite.reduce((a, [, n]) => a + n, 0)
  }
}

module.exports = {
  inferFacets, siteKey, hostRaw, facetKey, groupBySite, summary, migrateTags, inferAppFamily,
  CONTENT_KIND, KIND_LABEL, VALID_KINDS, VALID_AUDS, VALID_ACCESS, VALID_PURPOSE, VALID_SURFACE,
  VALID_APP, APP_LABEL
}
