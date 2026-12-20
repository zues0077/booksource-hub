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
const VALID_AUDS = ['general', 'female', 'liubei', 'adult', 'unknown'] // 兼容历史值；对外收敛为 general/adult
const VALID_GRADE = ['general', 'adult'] // 内容分级：普通/成人（成人含原刘备）
const VALID_GENRE = ['腐向BL', '百合GL', '同志Gay', '言情BG'] // 题材标签（女频上位类的细分）
const VALID_ACCESS = ['free', 'login', 'vip', 'unknown']
const VALID_PURPOSE = ['reading', 'search', 'tts', 'export']
const VALID_SURFACE = ['web', 'desktop', 'mobile', 'app-api', 'fusion']

/**
 * 待验（unverified）：引擎测不了但站点可能可用的源，与失效源严格区分。
 * - needs_interaction：需登录/交互（webJs 非空 / webView:true / loginUrl-Cookie / 表单点击滑动语义）。
 * - unsupported：引擎无对应执行/嗅探能力（非文本 type 但只支持文本、sourceRegex 嗅探 mp3/mp4/m3u8、需原生 WebView/第三方 App 跳转）。
 * 两类都不是失效——服务端测活引擎没拿到确定结论（JS 未执行/要登录/需原生 WebView），不代表只能手机用；
 * 可在手机 Legado 自行导入试用，故单独发布供订阅验证。
 * 注意：本模块只读 health.status 分类，不产生/修改状态——与「测活引擎」组通过 status 字段解耦。
 */
const VERIFY_NEEDS_INTERACTION = 'needs_interaction'
const VERIFY_UNSUPPORTED = 'unsupported'
const VERIFY_KINDS = [VERIFY_NEEDS_INTERACTION, VERIFY_UNSUPPORTED]
const UNVERIFIED_LABEL = { needs_interaction: '需交互', unsupported: '引擎不支持' }

/** 取源的健康状态字符串（无 health 视为 ok，对齐 publisher.exportSources 的现有默认） */
function healthStatus(source) {
  const h = source && source._meta && source._meta.health
  return (h && h.status) || 'ok'
}

/** 是否为待验源（needs_interaction 或 unsupported）；按 health.status 判定 */
function isUnverified(source) { return VERIFY_KINDS.includes(healthStatus(source)) }

/** 待验子类：needs_interaction / unsupported；非待验返回 '' */
function verifyKind(source) {
  const st = healthStatus(source)
  return st === VERIFY_NEEDS_INTERACTION || st === VERIFY_UNSUPPORTED ? st : ''
}

/**
 * 纯发现型源（discovery_only）：searchUrl 为空、但有 exploreUrl + ruleExplore——
 * 只能"发现"页选分类翻列表，没有全局搜索入口，搜书名搜不到。Legado 里这类源是正常可用的，
 * 但测活引擎用搜索测会判 invalid(no_url)/needs_interaction——是"拿搜索的尺子量浏览型源"，非失效。
 * 识别只用可信字段 searchUrl/exploreUrl/ruleExplore，不扫 ruleSearch 正文：
 *   即使源带 ruleSearch，只要 searchUrl 为空（搜索入口没配），仍算纯发现型。
 */
const DISCOVERY_ONLY = 'discovery_only'
const DISCOVERY_LABEL = '仅发现'
function isBlank(v) { return v == null || String(v).trim() === '' }
function isDiscoveryOnly(source) {
  const s = source || {}
  return isBlank(s.searchUrl) && !isBlank(s.exploreUrl) && !isBlank(s.ruleExplore)
}

/**
 * 内容分级信号：成人=年龄限制级。不含裸"bl/gay"（易误伤 public/blade/Jable/gayuan）。
 */
const ADULT_SIG = /成人|18\+|r18|nsfw|福利|porn|adult|涩漫|色漫|肉漫|🔞|禁漫|色情|黄漫|hentai|18禁|限制级|成人向/i
/**
 * 女性向/性向题材词表：命中即 female=true + 对应 genre 标签。
 * 只用中文词 + 明确域名白名单；短英文 bl/gay 需配合明确域名，排除误伤。
 */
const FEMALE_SIG = {
  '腐向BL': {
    // 注意：判定用的正则不要带 g 标志——共享对象 .test() 会推进 lastIndex 造成交替误判
    words: /耽美|耽漫|腐漫|腐向|腐女|主受|主攻|双男主|yaoi|boyslove/i,
    domains: /mybl\.|boylove|boylov\.|ydan\.|yidan\.|dmxs\.|blxsw\.|gaygg\.|fuhouse\.|fumanmanhua/i
  },
  '百合GL': {
    words: /百合|yuri|girlslove/i,
    domains: /yamibo\./i
  },
  '同志Gay': {
    words: /同志|男同|蔷薇/i,
    domains: /(?!)/ // 永不匹配：不靠域名裸匹配（排除 magayuan 等）；不能用 /^$/，它对空 URL 会误命中
  },
  '言情BG': {
    // 收紧：裸"言情小说"会误伤普通小说站（如"乐文小说 group=普通,言情"），
    // 改为要求更明确的女频信号；题材与分级正交，宁可少判不误伤。
    words: /言情小说网|言情文学网|女生网|女频言情|言情频道/i,
    domains: /yqxz\./i
  }
}
// 明确排除的误伤：命中这些即不算女性向（即便文本里有 bl/gay 字母）
const FEMALE_EXCLUDE = /public\.|blade|jable|plent|magayuan|comicbl|评书/i
/** 女性向推断的可信文本：绝不含规则JSON（普通小说站规则里满是"言情/百合"泛词） */
function femaleText(s) {
  const meta = (s && s._meta) || {}
  const tags = meta.tags || []
  return [
    s && s.bookSourceName, s && s.bookSourceGroup, s && s.bookSourceComment,
    s && s.bookSourceUrl,
    Array.isArray(tags) ? tags.join(' ') : String(tags)
  ].filter(Boolean).join(' ').toLowerCase()
}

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

/**
 * 内容分类：grade（普通/成人）+ female（女频布尔）+ genre[]（题材标签）。
 * 三者正交可叠加：成人+女频可共存。文本用 name/group/tags/url 综合判定。
 */
function inferGender(s, ev) {
  const src = s || {}
  const fText = femaleText(src)                     // 可信字段：name/group/comment/url/tags，绝不碰规则JSON
  const adultText = fText                           // 成人信号同样只用可信字段（规则里的 por n/福利会误判）
  const meta = src._meta || {}
  const manual = meta.manual || {}
  const mf = manual.facets || {}
  const tags = manual.tags || meta.tags || []
  const tagText = Array.isArray(tags) ? tags.join(' ') : String(tags)

  // ---- 女频 + 题材：先算，因题材与分级正交——命中题材的源不再因伴生的🔞/成人标记升级为成人 ----
  let female = false
  const genre = []
  if (typeof mf.female === 'boolean') female = mf.female
  const excluded = FEMALE_EXCLUDE.test(fText)
  if (!excluded) {
    // 显式"女频"标签直接算女性向（genre 细分由下面词表补）
    if (/女频|女頻|女性向/.test(fText)) female = true
    const url = String(src.bookSourceUrl || '')
    for (const [g, sig] of Object.entries(FEMALE_SIG)) {
      if (sig.words.test(fText) || sig.domains.test(url) || sig.domains.test(fText)) {
        genre.push(g)
        female = true
      }
    }
  }
  const hasGenre = genre.length > 0

  // ---- 成人分级：人工优先，再信号 ----
  // 定案：题材(BL/GL/Gay/言情)与分级正交——命中题材即视为 general，
  // 不再因 group/name 里伴生的 🔞/禁漫/成人书源 等标记升级为成人；无题材的源维持原判定。
  let grade = 'general'
  if (mf.grade && VALID_GRADE.includes(mf.grade)) grade = mf.grade
  else if (manual.audience && (manual.audience === 'liubei' || manual.audience === 'adult')) grade = 'adult'
  else if (mf.audience && (mf.audience === 'liubei' || mf.audience === 'adult')) grade = 'adult'
  else if (!hasGenre && ADULT_SIG.test(adultText)) grade = 'adult'
  else if (!hasGenre) {
    // 兼容历史 audience 值
    const aud = meta.audience || ''
    if (aud === 'liubei' || aud === 'adult') grade = 'adult'
    // migrated tags 里的成人/刘备
    if (/成人|刘备|r18/i.test(tagText)) grade = 'adult'
  }
  return {
    grade,
    female: !!female,
    genre: genre.filter(v => VALID_GENRE.includes(v))
  }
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
  const gender = inferGender(s, ev)
  const migrated = migrateTags(meta.tags || [])
  const manualFacets = manual.facets || {}

  // 人工覆盖：manual.facets.contentKind / audience / surface[] / access[] / appFamily / grade / female 等
  const contentKind = manualFacets.contentKind || migrated.contentKind || kind.value
  // audience 对外收敛为 general/adult：兼容读取 liubei/female/adult
  const rawAud = manual.audience || manualFacets.audience || migrated.audience || meta.audience || 'general'
  const audience = (rawAud === 'liubei' || rawAud === 'adult') ? 'adult'
    : (rawAud === 'female' ? (gender.female ? 'adult' : 'general') : rawAud)
  const grade = manualFacets.grade && VALID_GRADE.includes(manualFacets.grade) ? manualFacets.grade : gender.grade
  const female = typeof manualFacets.female === 'boolean' ? manualFacets.female : gender.female
  const accessVals = (manualFacets.access && manualFacets.access.slice()) || (access.length ? access.map(x => x.value) : migrated.access)
  const surfaceVals = (manualFacets.surface && manualFacets.surface.slice()) || surface.map(x => x.value)
  const purposeVals = (manualFacets.purpose && manualFacets.purpose.slice()) || purpose.map(x => x.value)
  const appFamily = manualFacets.appFamily || app.value

  return {
    siteKey: siteKey(s),
    appFamily: VALID_APP.includes(appFamily) ? appFamily : 'unknown',
    grade: VALID_GRADE.includes(grade) ? grade : 'general',
    female: !!female,
    genre: gender.genre,
    contentKind: VALID_KINDS.includes(contentKind) ? contentKind : 'unknown',
    audience: audience === 'adult' ? 'adult' : (audience === 'female' ? 'general' : (VALID_AUDS.includes(audience) ? audience : 'general')),
    access: accessVals.filter(v => VALID_ACCESS.includes(v)),
    purpose: purposeVals.filter(v => VALID_PURPOSE.includes(v)),
    surface: surfaceVals.filter(v => VALID_SURFACE.includes(v)),
    freeTags: migrated.freeTags,
    confidence: {
      contentKind: kind.confidence,
      surface: surface.length ? 'medium' : 'low',
      access: access.length ? 'medium' : 'low',
      purpose: 'low',
      appFamily: app.confidence,
      grade: gender.grade === 'adult' ? 'high' : 'low'
    },
    provenance: {
      contentKind: kind.source,
      surface: surface.length ? surface[0].source : '',
      appFamily: app.evidence,
      grade: gender.genre.length ? 'genre-signal' : (gender.grade === 'adult' ? 'adult-signal' : ''),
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
  const byGrade = {}, byGenre = {}
  let femaleCount = 0
  for (const s of list) {
    const f = inferFacets(s)
    byKind[f.contentKind] = (byKind[f.contentKind] || 0) + 1
    byAudience[f.audience] = (byAudience[f.audience] || 0) + 1
    byApp[f.appFamily] = (byApp[f.appFamily] || 0) + 1
    byGrade[f.grade] = (byGrade[f.grade] || 0) + 1
    if (f.female) femaleCount++
    for (const g of (f.genre || [])) byGenre[g] = (byGenre[g] || 0) + 1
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
    byGrade: byGrade,
    byGenre: byGenre,
    femaleCount,
    siteCount: Object.keys(bySite).length,
    multiSourceSites: multiSite.length,
    multiSourceItems: multiSite.reduce((a, [, n]) => a + n, 0)
  }
}

module.exports = {
  inferFacets, siteKey, hostRaw, facetKey, groupBySite, summary, migrateTags, inferAppFamily, inferGender,
  isUnverified, verifyKind, healthStatus, VERIFY_KINDS, VERIFY_NEEDS_INTERACTION, VERIFY_UNSUPPORTED, UNVERIFIED_LABEL,
  isDiscoveryOnly, DISCOVERY_ONLY, DISCOVERY_LABEL,
  CONTENT_KIND, KIND_LABEL, VALID_KINDS, VALID_AUDS, VALID_GRADE, VALID_GENRE, VALID_ACCESS, VALID_PURPOSE, VALID_SURFACE,
  VALID_APP, APP_LABEL
}
