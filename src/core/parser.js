'use strict'
/**
 * 解析归一：json/txt/JSONL → 标准 BookSource / RssSource / ReplaceRule。
 * 兼容 legado 官方多种导入形态（见实施方案 §4.3）。
 */

const crypto = require('node:crypto')
const facets = require('./facets')

/**
 * 书源类型（对齐 legado 官方 BookSourceType.kt：0文本/1音频/2图片(漫画)/3文件/4视频）。
 * mediaType 用字符串，表达力比数字强，也便于对接其它 app 的格式（香色用 text/audio/comic/video）。
 */
const MEDIA_TYPE = { 0: 'text', 1: 'audio', 2: 'comic', 3: 'file', 4: 'video' }
const MEDIA_LABEL = { text: '文本', audio: '有声', comic: '漫画/图片', file: '文件', video: '视频' }

/**
 * 从 bookSourceGroup 原始自由文本（逗号分隔、含 emoji/噪声）提取归一化标签。
 * 社区实证：🎨漫画 / 漫画 / 漫画 书源 指同一类；成人/女性靠关键词识别。
 * 产品定案：成人源统一并入「成人」分级（旧称刘备）——自动分类时 audience=adult，
 * group 自动追加 🚬刘备 标签；女频/腐向改为标签+题材，不再作为 audience。
 * 返回 { tags: [...], audience: 'adult'|'general' }
 */
const LIUBEI_GROUP = '🚬刘备'
/** 给分组字符串追加 🚬刘备（去重、保留原样内容）；已含「刘备」字样则不重复加 */
function withLiubeiGroup(groupText) {
  const s = String(groupText || '').trim()
  if (/刘备/.test(s)) return s
  return s ? s + ',' + LIUBEI_GROUP : LIUBEI_GROUP
}

function classifyGroups(groupText) {
  const raw = String(groupText || '')
    .split(/[,，、\s]+/)
    .map(s => s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, '').trim()) // 去 emoji
    .filter(Boolean)
  const tags = []
  const add = t => { if (t && !tags.includes(t)) tags.push(t) }
  let audience = 'general'
  for (const g of raw) {
    const low = g.toLowerCase()
    if (/漫画|漫畫|comic|图片|圖片|image|图源/.test(low)) add('漫画')
    else if (/有声|听书|聽書|audio|音频|音頻|朗读|朗讀|tts/.test(low)) add('有声')
    else if (/视频|視頻|video|影视|影視/.test(low)) add('视频')
    else if (/女频|女頻|女性|female|言情|腐|耽美|百合|同志/.test(low)) add('女频')
    else if (/成人|18\+|r18|nsfw|福利|禁漫|🔞|hentai/.test(low)) { add('成人'); audience = 'adult' }
    else add(g) // 其它分组原样保留为标签
  }
  if (audience === 'adult') add('刘备')
  return { tags, audience }
}

/** 统一分类入口：给 UI 与 API 共用。输入是归一后的 source 对象。 */
function classifySource(source) {
  const t = Number((source && source.bookSourceType) != null ? source.bookSourceType : 0)
  const mediaType = MEDIA_TYPE[t] || 'text'
  const grp = (source && source.bookSourceGroup) || ''
  const { tags, audience } = classifyGroups(grp)
  // 成人判定统一走 facets（唯一入口），与 normalize 一致；facets 只用可信字段、不扫 ruleSearch。
  const isAdult = facets.inferFacets(source).grade === 'adult' || audience === 'adult'
  const outTags = isAdult && !tags.includes('刘备') ? tags.concat('刘备') : tags
  return {
    mediaType,
    mediaLabel: MEDIA_LABEL[mediaType] || mediaType,
    tags: outTags,
    audience: isAdult ? 'adult' : 'general',
    bookSourceGroup: isAdult ? withLiubeiGroup(grp) : grp,
    targetApp: (source && source._meta && source._meta.targetApp) || facets.inferAppFamily(source).value,
    rawFormat: (source && source._meta && source._meta.rawFormat) || 'legado-json'
  }
}

/** 取列表：顶层数组 / 常见包装对象 / 单对象 / JSONL */
function parseSourceList(text, kind = 'bookSource') {
  const raw = String(text || '').replace(/^\uFEFF/, '').trim()
  if (!raw) return { items: [], errors: ['空内容'] }

  // JSONL：逐行对象
  if (!raw.startsWith('[') && !raw.startsWith('{')) {
    const items = []
    const errors = []
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try { items.push(JSON.parse(s)) } catch (e) { errors.push('JSONL 行解析失败: ' + s.slice(0, 40)) }
    }
    return { items, errors }
  }

  let data
  try { data = JSON.parse(raw) }
  catch (e) {
    // 整段不是合法 JSON → 回退 JSONL（可能是多行对象，每行独立合法）
    const items = []
    const errors = []
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim()
      if (!s) continue
      try { items.push(JSON.parse(s)) } catch (e2) { errors.push('JSONL 行解析失败: ' + s.slice(0, 40)) }
    }
    if (items.length) return { items, errors }
    return { items: [], errors: ['不是合法 JSON: ' + String(e.message).slice(0, 60)] }
  }

  if (Array.isArray(data)) return { items: data, errors: [] }
  if (data && typeof data === 'object') {
    for (const key of ['sources', 'bookSources', 'data', 'list', 'items', 'rules', 'replaceRules', 'rssSources']) {
      if (Array.isArray(data[key])) return { items: data[key], errors: [] }
    }
    // {"sourceUrls":[...]} 是"链接清单"而非书源本体：urlList 交给 collector 提示/后续二次下载，
    // 不在这里静默吞掉（collector 会打 warn 并在结果里标 skippedUrls）
    if (Array.isArray(data.sourceUrls)) return { items: [], errors: [], urlList: data.sourceUrls }
    return { items: [data], errors: [] } // 单对象
  }
  return { items: [], errors: ['未知结构'] }
}

/** 去掉 bookSourceUrl 尾部的 ##组名 / #模块 注释（漫画版/听书版保留） */
function normalizeSourceUrl(url) {
  let s = String(url || '').trim()
  const i = s.indexOf('#')
  if (i > 0) {
    const tail = s.slice(i + 1)
    // 保留 special 标记
    if (tail === '漫画版' || tail === '听书版') return s
    s = s.slice(0, i)
  }
  return s.replace(/\/+$/, '')
}

/** 提取 URL 尾部的注释（##组名 / #模块），供 originNote 保留；不改动 normalizeSourceUrl 行为 */
function extractUrlNote(url) {
  const s = String(url || '')
  const i = s.indexOf('#')
  if (i <= 0) return ''
  const tail = s.slice(i + 1).trim()
  return tail && tail !== '漫画版' && tail !== '听书版' ? tail : ''
}

/** 计算规则指纹：剔除排序/开关字段后的内容 sha256（checkContent 语义） */
function ruleFingerprint(src) {
  const clean = Object.assign({}, src)
  for (const k of ['customOrder', 'enabled', 'enabledExplore', 'lastUpdateTime', 'respondTime', 'weight', '_meta']) {
    delete clean[k]
  }
  return crypto.createHash('sha256').update(JSON.stringify(clean)).digest('hex')
}

/** 归一一条书源；非法返回 null */
function normalizeBookSource(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const url = normalizeSourceUrl(raw.bookSourceUrl || raw.url || raw.sourceUrl)
  if (!url) return null
  if (raw.sourceUrl && !raw.bookSourceUrl) return null // 有 sourceUrl 无 bookSourceUrl = 订阅源，别当书源

  const out = {
    bookSourceUrl: url,
    bookSourceName: String(raw.bookSourceName || raw.name || '未命名').trim(),
    bookSourceGroup: String(raw.bookSourceGroup || raw.sourceGroup || raw.group || '未分组'),
    bookSourceType: Number(raw.bookSourceType != null && raw.bookSourceType !== '' ? raw.bookSourceType : 0),
    enabled: raw.enabled !== false && raw.enable !== false,
    searchUrl: raw.searchUrl || '',
    exploreUrl: raw.exploreUrl || '',
    ruleSearch: raw.ruleSearch || null,
    ruleBookInfo: raw.ruleBookInfo || null,
    ruleToc: raw.ruleToc || null,
    ruleContent: raw.ruleContent || null,
    ruleExplore: raw.ruleExplore || null,
    concurrentRate: raw.concurrentRate || '',
    header: raw.header || '',
    jsLib: raw.jsLib || '',
    mainJs: raw.mainJs || '',
    loginUrl: raw.loginUrl || '',
    loginUi: raw.loginUi || '',
    loginCheckJs: raw.loginCheckJs || '',
    lastUpdateTime: Number(raw.lastUpdateTime || 0)
  }
  // 原作者备注：采集环节不再丢弃（过去白名单遗漏，导致同站多源无说明）
  if (raw.bookSourceComment) out.bookSourceComment = String(raw.bookSourceComment).slice(0, 500)
  // 只收结构合法的源；类型放开到 0~4（文本/音频/图片/文件/视频），不再只收文本
  if (!(out.bookSourceType in MEDIA_TYPE)) return null
  if (!out.searchUrl && !out.exploreUrl) return null

  // 成人判定统一走 facets.inferFacets（唯一入口）：audience/grade/group/刘备标签四处同源，
  // 且 inferGender 只用可信字段、不扫 ruleSearch——避免规则里泛词误伤、避免三套口径不同步。
  const f0 = facets.inferFacets(out)
  const isAdult = f0.grade === 'adult'
  if (isAdult) out.bookSourceGroup = withLiubeiGroup(out.bookSourceGroup)
  const cls = classifyGroups(out.bookSourceGroup)
  if (isAdult && !cls.tags.includes('刘备')) cls.tags.push('刘备')
  // APP 归属：按结构推断（不再写死 legado3）；rawFormat 随之确定
  const appInfo = facets.inferAppFamily(out)
  const rawFormatByApp = { 'legado-js': 'legado-js', xiangse: 'xbs', yiciyuan: 'yiciyuan-json', qread: 'legado-json', ifreetime: 'ibs' }
  out._meta = {
    source: upstreamId,
    fetchedAt: Date.now(),
    sha256: ruleFingerprint(raw),
    mediaType: MEDIA_TYPE[out.bookSourceType],
    tags: cls.tags,
    audience: isAdult ? 'adult' : 'general',
    targetApp: appInfo.value,
    rawFormat: rawFormatByApp[appInfo.value] || 'legado-json',
    health: { status: 'pending', checkedAt: 0, latencyMs: 0, detail: '', revision: ruleFingerprint(raw) }
  }
  // yck 来源标注（与 targetApp 正交）：采集器在 raw 上注入 _yckApp/_yckSub，有才写，保持旧源兼容
  if (raw._yckApp) out._meta.yckApp = String(raw._yckApp)
  if (raw._yckSub) out._meta.endpoint = String(raw._yckSub)
  // URL 尾部注释保留（##组名等），供同站多源说明
  const originNote = extractUrlNote(raw.bookSourceUrl || raw.url || '')
  if (originNote) out._meta.originNote = originNote
  // 自动用途提示 profile（端/形态）：从 name/group/comment/emoji/URL 提取，人工 _meta.manual 优先
  out._meta.profile = inferProfile(out)
  // 分面分类落库：复用上面已算的 f0（group 加了🚬刘备后 siteKey/grade 不变，可安全复用）
  out._meta.facets = f0
  return out
}

/**
 * 自动用途提示：返回 ['comic','audio','mobile','desktop','app-api','fusion','backup'] 子集。
 * 只是提示，人工可改；每条同站多源据此显示"这是漫画版/手机版…"。
 */
function inferProfile(src) {
  const text = [src.bookSourceName, src.bookSourceGroup, src.bookSourceComment,
    src.bookSourceUrl, src.searchUrl, src._meta && src._meta.originNote]
    .filter(Boolean).join(' ').toLowerCase()
  const out = []
  const add = v => { if (!out.includes(v)) out.push(v) }
  if (/漫画|漫畫|comic|🎨/.test(text)) add('comic')
  if (/听书|有声|audio|📻|🎧|tts/.test(text)) add('audio')
  if (/手机|wap|mobile|📱|🌐/.test(text) || /^(?:m|wap|mobile)\./.test(facets.hostRaw(src))) add('mobile')
  if (/电脑版|pc版|\bpc\b|桌面|💻/.test(text)) add('desktop')
  if (/\/app\/|\/api\/|客户端|接口/.test(text)) add('app-api')
  if (/\n/.test(String(src.bookSourceUrl || '')) || /融合|聚合|多线路|备用线路/.test(text)) add('fusion')
  if (/备用|backup/.test(text)) add('backup')
  return out
}

/** 归一 RssSource（主键 sourceUrl） */
function normalizeRssSource(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const url = String(raw.sourceUrl || '').trim()
  if (!url) return null
  // 订阅源主键 sourceUrl 是抓列表地址，必须是合法 HTTP(S) URL。
  // 挡住明确脏数据：data:/legado:///@js:/纯文本/控制字符等（参照 normalizeTts 风格，不过度防御）。
  // 花括号是 Legado 合法语法（{{page}} 分页、,{"js":...} 选项），不能一刀切拒——生产实证 2716 条合法源里 207 条用它。
  if (!/^https?:\/\//i.test(url)) return null
  if (/[\r\n\t\u0000-\u001f]/.test(url)) return null
  if (/@js:|<js>/i.test(url)) return null // 只挡明确注入前缀；花括号放行（由规则1/2/4 兜底挡脏数据）
  try { if (!new URL(url).hostname) return null } catch (e) { return null }
  const out = {
    sourceUrl: url,
    sourceName: String(raw.sourceName || '未命名订阅').trim(),
    sourceGroup: String(raw.sourceGroup || ''),
    sourceIcon: raw.sourceIcon || '',
    enabled: raw.enabled !== false,
    sortUrl: raw.sortUrl || '',
    ruleArticles: raw.ruleArticles || '',
    ruleTitle: raw.ruleTitle || '',
    rulePubDate: raw.rulePubDate || '',
    ruleLink: raw.ruleLink || '',
    singleUrl: raw.singleUrl || false,
    enableJs: raw.enableJs || false,
    customOrder: Number(raw.customOrder || 0)
  }
  out._meta = { source: upstreamId, fetchedAt: Date.now(), sha256: crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex') }
  if (raw._yckApp) out._meta.yckApp = String(raw._yckApp)
  if (raw._yckSub) out._meta.endpoint = String(raw._yckSub)
  return out
}

/** 归一替换规则（主键 pattern） */
function normalizeReplaceRule(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const pattern = String(raw.pattern || '')
  if (!pattern) return null
  let isRegex = raw.isRegex !== false
  if (isRegex) {
    try { new RegExp(pattern) } catch (e) { return null }
  }
  const out = {
    name: String(raw.name || ''),
    group: String(raw.group || raw.groupName || ''),
    pattern,
    replacement: String(raw.replacement || ''),
    isRegex,
    scope: String(raw.scope || ''),
    scopeTitle: raw.scopeTitle === true,
    scopeContent: raw.scopeContent !== false,
    excludeScope: String(raw.excludeScope || ''),
    isEnabled: raw.isEnabled !== false,
    timeoutMillisecond: Number(raw.timeoutMillisecond || 3000),
    order: Number(raw.order || raw.sortOrder || 0)
  }
  out._meta = { source: upstreamId, fetchedAt: Date.now(), sha256: crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex') }
  return out
}

/** 归一网络 TTS 引擎（HttpTTS）。主键 name|url 落到稳定的 key 字段——上游 id 有重复(实测545条仅503唯一)，不能用。 */
function normalizeTts(raw, upstreamId = '') {
  if (!raw || typeof raw !== 'object') return null
  const name = String(raw.name || '').trim()
  const url = String(raw.url || '').trim()
  if (!name || !url) return null
  if (!/^https?:\/\//i.test(url) && !/^@js:/i.test(url)) return null // 只收 HTTP(S) 或 @js: 动态入口，过滤说明文档项
  const out = {
    key: name + '|' + url,
    name,
    url,
    contentType: String(raw.contentType || ''),
    header: String(raw.header || ''),
    concurrentRate: String(raw.concurrentRate || ''),
    enabled: raw.enabled !== false,
    loginUrl: String(raw.loginUrl || ''),
    loginUi: String(raw.loginUi || ''),
    loginCheckJs: String(raw.loginCheckJs || ''),
    jsLib: String(raw.jsLib || ''),
    lastUpdateTime: Number(raw.lastUpdateTime || 0)
  }
  out._meta = { source: upstreamId, fetchedAt: Date.now(), sha256: crypto.createHash('sha256').update(JSON.stringify(raw)).digest('hex') }
  return out
}

module.exports = {
  parseSourceList, normalizeSourceUrl, extractUrlNote, ruleFingerprint,
  normalizeBookSource, normalizeRssSource, normalizeReplaceRule, normalizeTts,
  classifySource, classifyGroups, inferProfile, MEDIA_TYPE, MEDIA_LABEL, LIUBEI_GROUP, withLiubeiGroup
}
