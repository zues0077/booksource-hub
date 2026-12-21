'use strict'
/**
 * 发布产物：把池子里健康的书源/订阅/规则整理成 APP 可直接订阅的稳定 URL。
 * 定案（调研后）：主路径 = hub 发布内网 URL → 手机 Legado APP 直接订阅。
 *   legado-server 的 SSRF 防护拒绝内网目标，故不走 server 订阅这条路。
 *
 * 产物（data/publish/）：
 *   sources.json  书源数组（只含 ok/weak，按 weight 排序）
 *   sources-unverified.json  待验源（needs_interaction/unsupported，服务端没拿到确定结论但站点可能可用，可在手机 Legado 自行试用）
 *   sources-needs-login.json / sources-unsupported.json  待验源的两个子类视图（含义不同，可分别订阅）
 *   sources-discovery.json   纯发现型源（searchUrl 空+发现规则，只能浏览无搜索入口，带"仅发现"标签）
 *   rss.json      订阅源数组
 *   rules.json    替换规则数组
 *   tts.json      网络TTS朗读引擎数组（HttpTTS，静态配置免测活）
 *   manifest.json release_id / generated_at / 每文件 sha256+count（版本/幂等）
 *
 * 关键点：每条书源的 lastUpdateTime 必须随内容变化"严格递增"——APP 靠
 *   local.lastUpdateTime < remote.lastUpdateTime 判是否更新。
 *   早期实现用「固定基准 + 内容 hash 偏移」，哈希随机导致内容变化后时间戳可能变小、
 *   且常小于上游自带时间，APP 永不拉取。现改为持久化账本：每条源内容指纹变化时才
 *   分配新时间戳 = max(上次值+1, 墙上时钟)，保证严格递增且不低于上游原值。
 *   键顺序稳定（stableStringify），避免字段顺序抖动造成无谓更新。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const store = require('./store')
const category = require('./category')
const governance = require('./governance')
const facets = require('./facets')
const { pushLog } = require('./log')

const BASE_TIME = Date.UTC(2026, 0, 1) // 保留：供 fingerprintTimestamp 兼容旧测试

// 自定义筛选订阅的硬门槛：按池当前状态，可订阅 = 验证有效(ok/weak) + 待验证(needs_interaction/unsupported/js_error)。
// 用户拍板：待验证源允许订阅（服务端测活没拿到确定结论——JS 未执行/要登录/需网页渲染，
// 不代表手机才能用；手机 Legado 里可自行试用），放开让用户自行验证；
// 但不可用三态(blocked/dead/invalid)及未测/其他态仍不可订阅。快照可能过期，一切以池当前 status 为准。
const SUBSCRIBABLE = new Set(['ok', 'weak', 'needs_interaction', 'unsupported', 'js_error'])

function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex') }

/**
 * 发布安全门配置：读 config.default.json 的 publish 段 + data/config.json 覆盖（轻量深合并）。
 * guardMinCount：上一版入选数低于此值时不启用比例门（避免小样本/测试误触发）；guardMinRatio：本次/上一版的最低比例。
 * 默认 100 / 0.5——生产上一版几千条时生效，防网络抖动把订阅清空。
 */
function loadPublishGuard() {
  let def = {}
  try {
    const f = path.join(__dirname, '..', '..', 'config', 'config.default.json')
    def = (JSON.parse(fs.readFileSync(f, 'utf-8')).publish) || {}
  } catch (e) {}
  let user = {}
  try {
    const uf = store.dataPath('config.json')
    if (fs.existsSync(uf)) {
      const pc = (JSON.parse(fs.readFileSync(uf, 'utf-8')).publish)
      if (pc && typeof pc === 'object') user = pc
    }
  } catch (e) {}
  return {
    guardMinCount: Number(user.guardMinCount != null ? user.guardMinCount : def.guardMinCount) || 0,
    guardMinRatio: Number(user.guardMinRatio != null ? user.guardMinRatio : def.guardMinRatio) || 0
  }
}

/** 稳定序列化：对象键排序，避免等价内容因键顺序不同产生不同指纹 */
function stableStringify(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']'
  const out = {}
  for (const k of Object.keys(v).sort()) out[k] = v[k]
  return '{' + Object.keys(out).map(k => JSON.stringify(k) + ':' + stableStringify(out[k])).join(',') + '}'
}

/** 内容指纹（稳定序列化后取 sha256） */
function contentFingerprint(obj) { return sha(stableStringify(obj)) }

/**
 * 兼容旧接口：内容指纹 → 毫秒时间戳。
 * 注意：此函数本身仍非单调，仅供指纹演示/旧单测使用；发布链路已改用
 * allocateUpdateTime 的持久化账本保证严格递增。
 */
function fingerprintTimestamp(obj) {
  const h = sha(stableStringify(obj))
  const offset = parseInt(h.slice(0, 12), 16) % (365 * 24 * 3600 * 1000)
  return BASE_TIME + offset
}

/** 读取发布时间账本 { [id]: { fp, ts } } */
function loadUpdateLedger() {
  return store.readJson(store.dataPath('publish', 'update-ledger.json'), {})
}

/**
 * 为一条源分配 lastUpdateTime。
 * - 内容指纹没变 → 沿用旧时间戳（APP 不会重复拉取）；
 * - 首次出现或内容变了 → 新时间戳 = max(上游原值+1, 上次值+1, 墙上时钟)，严格递增。
 */
function allocateUpdateTime(id, content, originTime, ledger, dirty) {
  const fp = contentFingerprint(content)
  const prev = ledger[id]
  if (prev && prev.fp === fp && Number(prev.ts) > 0) return Number(prev.ts)
  const origin = Number(originTime) > 0 ? Number(originTime) : 0
  const last = prev && Number(prev.ts) > 0 ? Number(prev.ts) : 0
  const ts = Math.max(Date.now(), origin + 1, last + 1)
  ledger[id] = { fp, ts }
  if (dirty) dirty.add(id)
  return ts
}

/**
 * 只保留健康源（ok/weak），去掉内部 _meta 字段
 * @param ledger 可选：发布账本；不传时按内容生成但保证同内容稳定（单测用）
 */
function exportSources(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      if (governance.isExcludedFromPublish(s)) return false // 停用/拉黑/顶层 enabled:false 不发布
      // 纯发现型源（无搜索入口、只能浏览）单独发到 sources-discovery.json，不混入主 sources.json
      // ——与待验源隔离同理，便于用户把它们和"能搜索的源"区分开（用户明确要求单独分类）。
      if (facets.isDiscoveryOnly(s)) return false
      // legado 端报错回传（用户贴来的失效清单）→ 从主订阅剔除，另发 sources-legado-error.json 供核对/手机端手动删。
      // 只降级不删除、不拉黑；复测后已变 dead/invalid/blocked 的本来就会落出，人工 unmark 可恢复。
      if (governance.governance(s).legadoError) return false
      const st = (s._meta && s._meta.health && s._meta.health.status) || 'ok'
      return st === 'ok' || st === 'weak'
    })
    .sort((a, b) => {
      // 审核放行(approved)优先，其次按 weight
      const aa = !!(a._meta && a._meta.manual && a._meta.manual.approved) ? 1 : 0
      const bb = !!(b._meta && b._meta.manual && b._meta.manual.approved) ? 1 : 0
      if (aa !== bb) return bb - aa
      return (b.weight || 0) - (a.weight || 0)
    })
    .map(s => {
      const o = {}
      for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
      o.enabled = true // 能走到这里的都是启用的；停用的已被 filter 排除
      const content = { url: s.bookSourceUrl, rules: s.ruleSearch, toc: s.ruleToc, content: s.ruleContent, info: s.ruleBookInfo, header: s.header, group: s.bookSourceGroup, name: s.bookSourceName }
      o.lastUpdateTime = allocateUpdateTime('src:' + s.bookSourceUrl, content, s.lastUpdateTime, ownLedger, ownDirty)
      return o
    })
  if (!ledger) attachPendingLedger(out, ownLedger, ownDirty)
  return out
}

/** 单测等不传 ledger 的场景：把本次账本挂到返回数组上供 publishAll 之外使用（无副作用落盘） */
function attachPendingLedger(arr, ledger, dirty) { Object.defineProperty(arr, '_updateLedger', { value: { ledger, dirty }, enumerable: false }) }

/**
 * 待验源导出：needs_interaction（需登录/交互）/ unsupported（引擎无执行能力）。
 * 与 exportSources 同源不同筛选——这两类不是失效，站点可能可用，单独发布让手机 Legado 自行验证。
 * - 同样受治理排除（停用/拉黑）约束；
 * - 同样走发布账本分配严格递增的 lastUpdateTime（用不同 key 前缀，避免与主 sources.json 互相干扰）；
 * - 每条写入 verifyKind 保留两类的内部区分（含义不同），不加 _meta。
 * 注意：这里不引用 checker/ruleEngine，只读 health.status，与「测活引擎」组解耦。
 */
function exportUnverified(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      if (governance.isExcludedFromPublish(s)) return false
      // 纯发现型源单独归类，不重复进待验订阅（其健康状态是搜索口径误判，不具备待验意义）
      if (facets.isDiscoveryOnly(s)) return false
      return facets.isUnverified(s)
    })
    .sort((a, b) => {
      const aa = !!(a._meta && a._meta.manual && a._meta.manual.approved) ? 1 : 0
      const bb = !!(b._meta && b._meta.manual && b._meta.manual.approved) ? 1 : 0
      if (aa !== bb) return bb - aa
      return (b.weight || 0) - (a.weight || 0)
    })
    .map(s => {
      const o = {}
      for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
      o.enabled = true
      o.verifyKind = facets.verifyKind(s) // needs_interaction | unsupported，供子类视图拆分与手机端辨识
      const content = { url: s.bookSourceUrl, rules: s.ruleSearch, toc: s.ruleToc, content: s.ruleContent, info: s.ruleBookInfo, header: s.header, group: s.bookSourceGroup, name: s.bookSourceName }
      o.lastUpdateTime = allocateUpdateTime('unverified:' + s.bookSourceUrl, content, s.lastUpdateTime, ownLedger, ownDirty)
      return o
    })
  if (!ledger) attachPendingLedger(out, ownLedger, ownDirty)
  return out
}

/**
 * 纯发现型源导出：searchUrl 空 + exploreUrl + ruleExplore，只能在"发现"页浏览、无全局搜索入口。
 * 这是结构性分类，与测活状态无关——发现型源没有搜索入口，测活引擎用"搜索"测它根本不适用：
 * 未测的 pending、或测出来的 invalid/dead（failureReason 可能是 http_4xx/network/no_url 等）
 * 都可能是"拿搜索的尺子量浏览型源"的误判，网站可能好好的，只是没有搜索入口。
 * 故不按 health.status 做任何失效剔除（pending/ok/weak/needs_interaction/unsupported/invalid/dead 一律纳入），
 * 只按治理层排除（isExcludedFromPublish：人工停用/拉黑/顶层 enabled:false）。
 * 与 exportUnverified 同源同构：走独立账本前缀 'discovery:'，加 '仅发现' 标签。
 */
function exportDiscovery(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      // 结构性分类：只要是纯发现型源且未被治理排除，就纳入——不看 health.status。
      // 发现型源无搜索入口，搜索测活的失效判定（含 pending 未测、invalid/dead 等）对它不适用/不可信。
      return !governance.isExcludedFromPublish(s) && facets.isDiscoveryOnly(s)
    })
    .sort((a, b) => {
      const aa = !!(a._meta && a._meta.manual && a._meta.manual.approved) ? 1 : 0
      const bb = !!(b._meta && b._meta.manual && b._meta.manual.approved) ? 1 : 0
      if (aa !== bb) return bb - aa
      return (b.weight || 0) - (a.weight || 0)
    })
    .map(s => {
      const o = {}
      for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
      o.enabled = true
      o.discoveryOnly = true // 与 verifyKind 同层：供手机端/订阅清单识别纯发现型
      o.tag = facets.DISCOVERY_LABEL // '仅发现'：与项目"标签"口径一致，便于列表/筛选
      const content = { url: s.bookSourceUrl, rules: s.ruleSearch, explore: s.exploreUrl, ruleExplore: s.ruleExplore, toc: s.ruleToc, content: s.ruleContent, info: s.ruleBookInfo, header: s.header, group: s.bookSourceGroup, name: s.bookSourceName }
      o.lastUpdateTime = allocateUpdateTime('discovery:' + s.bookSourceUrl, content, s.lastUpdateTime, ownLedger, ownDirty)
      return o
    })
  if (!ledger) attachPendingLedger(out, ownLedger, ownDirty)
  return out
}

function exportRss(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      if (governance.isExcludedFromPublish(s)) return false
      // 订阅源是给手机 Legado 用的规则对象，大量是 JS 工具源/单URL/需登录源，
      // 服务端无 WebView/无登录UI，测活结论不可信（"服务端搜不出≠手机端搜不出"）。
      // 历史基线 2778/2820 条几乎全发布，设计意图就是订阅源不按服务端测活卡发布。
      // 这里只认 governance（停用/拉黑/顶层 enabled:false），完全不看 rssHealth，
      // 否则定时 checkRss 把源标成 dead/invalid 会让 rss.json 从 2778 暴跌到 66。
      return true
    })
    .map(s => {
      const o = {}
      for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
      const content = { url: s.sourceUrl, rules: s.ruleArticles, title: s.ruleTitle }
      o.lastUpdateTime = allocateUpdateTime('rss:' + s.sourceUrl, content, s.lastUpdateTime, ownLedger, ownDirty)
      return o
    })
  if (!ledger) attachPendingLedger(out, ownLedger, ownDirty)
  return out
}

function exportRules(pool) {
  return pool
    .filter(r => {
      if (governance.isExcludedFromPublish(r)) return false // 停用/拉黑/顶层 enabled:false 不发布
      // 替换规则是静态文本，不需要测活：uncheckable/pending/无 health 都应发布。
      // 只有明确判定失效(invalid/dead)的才排除——旧逻辑只发 ok/weak，导致静态规则永远发不出去。
      const st = (r._meta && r._meta.ruleHealth && r._meta.ruleHealth.status) || ''
      return st !== 'invalid' && st !== 'dead'
    })
    .map(r => {
      const out = {}
      for (const k of Object.keys(r)) if (k !== '_meta') out[k] = r[k]
      return out
    })
}

/** 网络 TTS 引擎：静态配置免测活（同替换规则），去 _meta 原样发布给 Legado 在线朗读音色导入 */
function exportTts(pool) {
  return pool
    .filter(t => {
      if (governance.isExcludedFromPublish(t)) return false
      const st = (t._meta && t._meta.ttsHealth && t._meta.ttsHealth.status) || ''
      return st !== 'invalid' && st !== 'dead'
    })
    .map(t => {
      const out = {}
      for (const k of Object.keys(t)) if (k !== '_meta') out[k] = t[k]
      return out
    })
}

/**
 * legado 端报错源导出：被用户回传 legado 端报错（_meta.manual.legadoError）的书源。
 * 这些源已从主 sources.json 剔除（legado 官方订阅更新只增量不删本地），
 * 单独发布便于核对并在手机上手动删除；不影响其它订阅。
 * 同样受治理排除（停用/拉黑）约束、同样走账本 (前缀 legado-error:)。
 */
function exportLegadoError(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      if (governance.isExcludedFromPublish(s)) return false
      if (facets.isDiscoveryOnly(s)) return false
      const le = governance.governance(s).legadoError
      if (!le) return false
      // 只保留"仍为可订阅态"的报错源；复测后已 dead/invalid/blocked 的自然落出（RSS/规则类不动）
      const st = (s._meta && s._meta.health && s._meta.health.status) || 'ok'
      return st === 'ok' || st === 'weak'
    })
    .map(s => {
      const o = {}
      for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
      o.enabled = true
      o.legadoError = governance.governance(s).legadoError
      const content = { url: s.bookSourceUrl, rules: s.ruleSearch, toc: s.ruleToc, content: s.ruleContent, info: s.ruleBookInfo, header: s.header, group: s.bookSourceGroup, name: s.bookSourceName, legadoError: o.legadoError }
      o.lastUpdateTime = allocateUpdateTime('legado-error:' + s.bookSourceUrl, content, s.lastUpdateTime, ownLedger, ownDirty)
      return o
    })
  if (!ledger) attachPendingLedger(out, ownLedger, ownDirty)
  return out
}

/** 生成全部产物，返回 manifest */
function publishAll(opts) {
  store.ensureDirs()
  const pubDir = store.dataPath('publish')
  fs.mkdirSync(pubDir, { recursive: true })

  const ledger = loadUpdateLedger()
  const dirty = new Set()
  const sourcePool = store.loadPool('sources')
  const allSources = exportSources(sourcePool, ledger, dirty)

  // 发布安全门（P4）：本次入选数骤降时不覆盖上一版，防网络抖动把订阅清空。
  // 仅当上一版 sources.json 存在且 count≥guardMinCount（默认100）时才比较比例；首次发布/小样本不拦截。
  const guard = Object.assign(loadPublishGuard(), (opts && opts.guard) || {})
  const prevFile = path.join(pubDir, 'sources.json')
  let prevCount = 0
  if (fs.existsSync(prevFile)) {
    try { const prev = store.readJson(prevFile, []); prevCount = Array.isArray(prev) ? prev.length : 0 } catch (e) {}
  }
  if (guard.guardMinCount > 0 && prevCount >= guard.guardMinCount && guard.guardMinRatio > 0) {
    const minAllowed = Math.floor(prevCount * guard.guardMinRatio)
    if (allSources.length < minAllowed) {
      const msg = `发布安全门触发：本次入选 ${allSources.length} < 上一版 ${prevCount} 的 ${Math.round(guard.guardMinRatio * 100)}%（${minAllowed}），保留上一版不发布`
      pushLog({ module: '发布', level: 'warn', msg })
      return {
        schema_version: 2,
        generated_at: new Date().toISOString(),
        guard: { triggered: true, reason: 'count_drop', prevCount, currentCount: allSources.length, minAllowed, minRatio: guard.guardMinRatio },
        files: {}, subscribe: {}, excluded: {}, blocked: true
      }
    }
  }
  const allUnverified = exportUnverified(sourcePool, ledger, dirty)
  const allDiscovery = exportDiscovery(sourcePool, ledger, dirty)
  const allLegadoError = exportLegadoError(sourcePool, ledger, dirty)
  const files = {
    'sources.json': allSources,
    'sources-unverified.json': allUnverified,
    'sources-discovery.json': allDiscovery,
    'sources-legado-error.json': allLegadoError,
    'rss.json': exportRss(store.loadPool('subscriptions'), ledger, dirty),
    'rules.json': exportRules(store.loadPool('rules')),
    'tts.json': exportTts(store.loadPool('tts'))
  }
  // 待验源两个子类视图：含义不同（需交互 vs 引擎不支持），可分别订阅；从已导出的待验数组派生，共享时间戳。
  for (const kind of facets.VERIFY_KINDS) {
    const vf = kind === facets.VERIFY_NEEDS_INTERACTION ? 'sources-needs-login.json' : 'sources-unsupported.json'
    const subset = allUnverified.filter(o => o.verifyKind === kind)
    if (subset.length) files[vf] = subset
  }

  // 内容分类订阅：成人(adult，含旧别名liubei) / 女频(female) / 题材标签(genre)；general 进全量不单列。
  // 每条源可同时属于多个分类文件（如 adult + female），各文件都是全量的一个子集。
  // 注意：这些派生分类只遍历 allSources（ok/weak）——待验源不进主分类统计，避免同一源既在未验证订阅
  // 又在成人/女频/按类型/按站订阅里重复出现造成混乱（与 adult/liubei 同源设计对齐）。
  const catOf = new Map()
  for (const s of sourcePool) {
    const cls = category.effectiveCategory(s)
    catOf.set(s.bookSourceUrl, {
      mediaType: cls.mediaType,
      adult: cls.grade === 'adult' || (cls.facets && cls.facets.grade === 'adult'),
      female: cls.female === true || !!(cls.facets && cls.facets.female),
      genre: cls.genre || (cls.facets && cls.facets.genre) || [],
      appFam: (cls.facets && cls.facets.appFamily) || ''
    })
  }
  for (const src of allSources) {
    const c = catOf.get(src.bookSourceUrl) || { mediaType: 'text', adult: false, female: false, genre: [], appFam: '' }
    // 媒体类型订阅：sources-{media}.json
    const mf = `sources-${c.mediaType}.json`
    if (!files[mf]) files[mf] = []
    files[mf].push(src)
    // 成人订阅：sources-adult.json + 旧别名 sources-liubei.json（向后兼容既有订阅链接）
    if (c.adult) {
      if (!files['sources-adult.json']) files['sources-adult.json'] = []
      files['sources-adult.json'].push(src)
      if (!files['sources-liubei.json']) files['sources-liubei.json'] = []
      files['sources-liubei.json'].push(src)
    }
    // 女频订阅（可与成人重叠）
    if (c.female) {
      if (!files['sources-female.json']) files['sources-female.json'] = []
      files['sources-female.json'].push(src)
    }
    // 题材标签订阅：sources-genre-<题材>.json
    for (const g of c.genre) {
      const gf = `sources-genre-${g}.json`
      if (!files[gf]) files[gf] = []
      files[gf].push(src)
    }
    // APP 订阅：sources-app-<app>.json（按目标APP/规则方言派生）
    if (c.appFam && c.appFam !== 'unknown') {
      const af = `sources-app-${c.appFam}.json`
      if (!files[af]) files[af] = []
      files[af].push(src)
    }
  }

  // 站点订阅：同站≥2源的站点各生成一份，方便按站订阅/比对；最多 50 个避免文件爆炸。
  // 复用已发布数组（allSources，已剔除 _meta 且分好 lastUpdateTime），按 siteKey 归组。
  const siteBuckets = new Map()
  for (const s of allSources) {
    const sk = facets.siteKey(s)
    if (!sk) continue
    if (!siteBuckets.has(sk)) siteBuckets.set(sk, [])
    siteBuckets.get(sk).push(s)
  }
  const siteDirs = Array.from(siteBuckets.entries())
    .filter(([, arr]) => arr.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .slice(0, 50)
  const siteFiles = {}
  for (const [sk, arr] of siteDirs) {
    const safe = sk.replace(/[^a-z0-9._-]/gi, '_')
    const fn = `sources-site-${safe}.json`
    files[fn] = arr
    siteFiles[fn] = sk
  }

  // 清理账本里已不在池中的条目（软删除/移除的源），避免无限增长
  const liveKeys = new Set([
    ...allSources.map(s => 'src:' + s.bookSourceUrl),
    ...allUnverified.map(s => 'unverified:' + s.bookSourceUrl),
    ...allDiscovery.map(s => 'discovery:' + s.bookSourceUrl),
    ...allLegadoError.map(s => 'legado-error:' + s.bookSourceUrl),
    ...files['rss.json'].map(s => 'rss:' + s.sourceUrl)
  ])
  for (const k of Object.keys(ledger)) if (!liveKeys.has(k)) { delete ledger[k]; dirty.add(k) }
  if (dirty.size) store.atomicWriteJson(path.join(pubDir, 'update-ledger.json'), ledger)
  const generatedAt = new Date().toISOString()
  const fileMeta = {}
  // 紧凑 JSON：text 是唯一文本源——原子写它、sha256/size 也从它算，三者显式同一文本，杜绝 manifest 校验失败。
  // 不动 store.atomicWriteJson（indent2，服务池/配置）；这里仿其 tmp+rename 原子性写紧凑文本。
  const atomicWriteText = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    fs.writeFileSync(tmp, text, 'utf-8')
    fs.renameSync(tmp, file)
  }
  for (const [name, data] of Object.entries(files)) {
    const text = JSON.stringify(data)
    atomicWriteText(path.join(pubDir, name), text)
    fileMeta[name] = { sha256: sha(text), size: Buffer.byteLength(text, 'utf-8'), count: data.length }
  }
  const MEDIA_LABEL = { text: '文本', audio: '有声', comic: '漫画', video: '视频', file: '文件' }
  const MEDIA = ['text', 'audio', 'comic', 'video', 'file']
  const AUD_LABEL = { adult: '成人', female: '女频', liubei: '刘备' }
  const AUDS = ['adult', 'female', 'liubei']
  const GENRES = ['腐向BL', '百合GL', '同志Gay', '言情BG']
  // APP 文案以 facets.APP_LABEL 为唯一来源，避免多处漂移
  const APP_LABEL = facets.APP_LABEL
  const subscribe = {
    'sources.json': { label: '全部书源', kind: 'sources', url: 'sources.json' },
    'rss.json': { label: '全部订阅', kind: 'rss', url: 'rss.json' },
    'rules.json': { label: '替换规则', kind: 'rules', url: 'rules.json', section: '功能' },
    'tts.json': { label: '网络TTS朗读源', kind: 'tts', url: 'tts.json', section: '功能' }
  }
  // 待验订阅：整批 + 两个子类（需交互 / 引擎不支持），手机端可分别订阅自行验证。
  if (files['sources-unverified.json'] && files['sources-unverified.json'].length) {
    subscribe['sources-unverified.json'] = { label: '待测/需交互书源', kind: 'sources', unverified: true, url: 'sources-unverified.json' }
  }
  if (files['sources-needs-login.json']) {
    subscribe['sources-needs-login.json'] = { label: '需登录/交互书源', kind: 'sources', unverified: true, verifyKind: facets.VERIFY_NEEDS_INTERACTION, url: 'sources-needs-login.json' }
  }
  if (files['sources-unsupported.json']) {
    subscribe['sources-unsupported.json'] = { label: '引擎未支持书源', kind: 'sources', unverified: true, verifyKind: facets.VERIFY_UNSUPPORTED, url: 'sources-unsupported.json' }
  }
  // 纯发现型订阅：无搜索入口、只能"发现"页浏览的源，带"仅发现"标签，单独订阅避免与能搜索的源混淆。
  if (files['sources-discovery.json'] && files['sources-discovery.json'].length) {
    subscribe['sources-discovery.json'] = { label: facets.DISCOVERY_LABEL + '书源', kind: 'sources', discoveryOnly: true, url: 'sources-discovery.json' }
  }
  // legado 端报错源（已从主 sources.json 剔除）：供核对、手机端手动删除；不自动删本地
  if (files['sources-legado-error.json'] && files['sources-legado-error.json'].length) {
    subscribe['sources-legado-error.json'] = { label: 'legado报错书源', kind: 'sources', legadoError: true, url: 'sources-legado-error.json' }
  }
  for (const m of MEDIA) if (files[`sources-${m}.json`]) {
    const item = { label: MEDIA_LABEL[m] + '书源', kind: 'sources', mediaType: m, audience: '', url: `sources-${m}.json` }
    if (m === 'audio') item.section = '功能' // 有声书源归入"功能"分组（主题/字体不做，只标三类）
    subscribe[`sources-${m}.json`] = item
  }
  for (const a of AUDS) if (files[`sources-${a}.json`]) {
    subscribe[`sources-${a}.json`] = { label: AUD_LABEL[a] + '书源', kind: 'sources', mediaType: '', audience: a, url: `sources-${a}.json` }
  }
  for (const g of GENRES) {
    const fn = `sources-genre-${g}.json`
    if (files[fn]) subscribe[fn] = { label: g + '书源', kind: 'sources', genre: g, url: fn }
  }
  for (const app of Object.keys(APP_LABEL)) {
    const fn = `sources-app-${app}.json`
    if (files[fn]) subscribe[fn] = { label: APP_LABEL[app] + '书源', kind: 'sources', appFamily: app, url: fn }
  }
  for (const [fn, sk] of Object.entries(siteFiles)) {
    subscribe[fn] = { label: sk + ' 站源', kind: 'sources', siteKey: sk, url: fn }
  }
  const excluded = {
    sources: sourcePool.filter(governance.isExcludedFromPublish).length,
    subscriptions: store.loadPool('subscriptions').filter(governance.isExcludedFromPublish).length,
    rules: store.loadPool('rules').filter(governance.isExcludedFromPublish).length,
    tts: store.loadPool('tts').filter(governance.isExcludedFromPublish).length
  }
  const manifest = {
    schema_version: 2,
    release_id: generatedAt.replace(/[:.]/g, '-'),
    generated_at: generatedAt,
    subscribe_note: '手机 Legado APP 网络导入/规则订阅这些 URL；内容更新后 lastUpdateTime 递增触发自动拉取。按类别订阅请选对应 URL。',
    files: fileMeta,
    subscribe: subscribe,
    excluded: excluded,
    guard: { triggered: false, prevCount, currentCount: allSources.length }
  }
  store.atomicWriteJson(path.join(pubDir, 'manifest.json'), manifest)
  pushLog({ module: '发布', level: 'info', msg: `发布完成：书源 ${fileMeta['sources.json'].count} / 订阅 ${fileMeta['rss.json'].count} / 规则 ${fileMeta['rules.json'].count} / TTS ${fileMeta['tts.json'].count} / 分类订阅 ${Object.keys(subscribe).length - 3} 个` })
  return manifest
}

/**
 * 一条源的可订阅标签集合（动态标签订阅与标签列表的唯一口径，避免两处漂移）。
 * 来源：_meta.tags ∪ _meta.facets.genre ∪ 分类标签(成人/刘备/adult + 女频)。
 */
function sourceTags(s) {
  const set = new Set()
  const meta = s._meta || {}
  for (const t of (meta.tags || [])) set.add(String(t))
  const f = meta.facets || {}
  for (const g of (f.genre || [])) set.add(String(g))
  const cls = category.effectiveCategory(s)
  if (cls.grade === 'adult' || f.grade === 'adult') { set.add('成人'); set.add('刘备'); set.add('adult') }
  if (cls.female === true || f.female === true) set.add('女频')
  return set
}

/**
 * 按标签动态过滤已发布书源（供 /publish/tag/<标签>.json 使用）。
 * 时间戳直接取自已发布 sources.json（与发布账本一致，稳定不抖动，不写账本）。
 */
function exportByTag(tag) {
  const pool = store.loadPool('sources')
  const tagsOf = new Map()
  for (const s of pool) tagsOf.set(s.bookSourceUrl, sourceTags(s))
  const published = store.readJson(store.dataPath('publish', 'sources.json'), [])
  const want = String(tag || '')
  return (Array.isArray(published) ? published : []).filter(o => {
    const set = tagsOf.get(o.bookSourceUrl)
    return set && (set.has(want) || set.has(want.toLowerCase()))
  })
}

/**
 * 自定义筛选订阅：从池按参数实时筛选，返回标准订阅 JSON 数组。
 * 供 GET /publish/filter.json?<参数> 使用（公开，手机 Legado 可扫码/订阅）。
 *
 * 安全口径（用户拍板）：可订阅 = 验证有效(ok/weak) + 待验证(needs_interaction/unsupported/js_error)；
 * 不可用三态(blocked/dead/invalid)及未测/其他态一律不可订阅。以池当前 status 为准（快照可能过期）。
 * 默认行为：不传 status 时仍只返回 ok/weak（兼容旧链接/旧测试）；显式传待验证态才放开。
 * 数据源从池现算（待验证源、js_error 不在固定快照里），输出逐条剔 _meta；治理停用/拉黑、
 * 纯发现型源一并排除。scope 参数保留但忽略其值（兼容旧链接）。
 *
 * 筛选口径与 GET /api/pool 保持一致（effectiveCategory + facets），但 tag 用 sourceTags()
 * 口径（与动态标签订阅一致），避免两处标签含义漂移。
 * 参数留空=不过滤；未知参数忽略；非法值因匹配不到而返回空数组（不抛错）。
 */
function exportByFilter(params) {
  params = params || {}
  const str = k => {
    const v = params[k]
    return v == null ? '' : String(v)
  }
  const f = {
    type: str('type').toLowerCase(),
    contentKind: str('contentKind').toLowerCase(),
    category: str('category').toLowerCase(),
    genre: str('genre'),
    surface: str('surface').toLowerCase(),
    site: str('site').toLowerCase(),
    status: str('status').toLowerCase().split(',').map(x => x.trim()).filter(Boolean),
    tag: str('tag'),
    app: str('app').toLowerCase(),
    q: str('q').toLowerCase()
    // scope 参数保留但忽略其值（兼容旧链接）：按池当前状态现算，详见函数注释
  }
  const limitRaw = Number(str('limit'))
  // 上限 3000：池现算后可用源约 2085、可用+待验证约 2642，2000 会截断，放宽到 3000 覆盖全量。
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(3000, Math.floor(limitRaw)) : 3000

  // 判定口径：s 必须是带 _meta 的池对象（health/facets 都在 _meta 上）
  function match(s) {
    // 安全排除：治理停用/拉黑（enabled:false 等）不漏出；纯发现型源单独订阅，不混入筛选订阅。
    if (governance.isExcludedFromPublish(s)) return false
    if (facets.isDiscoveryOnly(s)) return false
    // legado 端报错回传的源：与主 sources.json 同口径，不进动态筛选订阅
    if (governance.governance(s).legadoError) return false
    const cls = category.effectiveCategory(s)
    const fm = (s._meta && s._meta.facets) || cls.facets || facets.inferFacets(s)
    const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
    // 硬门槛：以池当前状态为准。可订阅白名单天然挡住 blocked/dead/invalid 等不可用态。
    if (!SUBSCRIBABLE.has(st)) return false
    if (f.q && !((s.bookSourceName || s.sourceName || '').toLowerCase().includes(f.q) || (s.bookSourceUrl || s.sourceUrl || '').toLowerCase().includes(f.q))) return false
    if ((f.type || f.contentKind)) {
      if (f.type && fm.contentKind !== f.type && cls.mediaType !== f.type) return false
      if (f.contentKind && fm.contentKind !== f.contentKind) return false
    }
    // 默认（未传 status）：仍只返回 ok/weak，兼容旧链接；显式传 status 才放开待验证态。
    if (f.status.length === 0) {
      if (st !== 'ok' && st !== 'weak') return false
    } else if (!f.status.includes(st)) return false
    // 内容分类：adult/female 可重叠；normal=两者皆否
    if (f.category) {
      const adult = cls.grade === 'adult' || fm.grade === 'adult'
      const female = cls.female === true || fm.female === true
      if (f.category === 'adult' && !adult) return false
      else if (f.category === 'female' && !female) return false
      else if (f.category === 'normal' && (adult || female)) return false
      else if (f.category !== 'adult' && f.category !== 'female' && f.category !== 'normal') return false // 非法值→空
    }
    if (f.genre) {
      const gs = cls.genre || fm.genre || []
      if (!gs.includes(f.genre)) return false
    }
    if (f.surface) {
      const sf = fm.surface || []
      if (f.surface === 'web') { if (!sf.includes('web') && !sf.includes('desktop')) return false }
      else if (!sf.includes(f.surface)) return false
    }
    if (f.site && !facets.siteKey(s).includes(f.site)) return false
    if (f.tag && !sourceTags(s).has(f.tag)) return false
    if (f.app && (fm.appFamily || '').toLowerCase() !== f.app) return false
    return true
  }

  // 从池现算：待验证源和 js_error 不在任何固定快照里，必须按池当前状态取。
  // match 已保证：治理排除/纯发现型剔除、只含可订阅态、默认只 ok/weak。输出逐条剔 _meta。
  const pool = store.loadPool('sources')
  const out = pool.filter(match).map(s => {
    const o = {}
    for (const k of Object.keys(s)) if (k !== '_meta') o[k] = s[k]
    return o
  })
  return out.slice(0, limit)
}

/** 列出所有可订阅标签（有已发布源），供前端订阅入口展示 */
function listPublishedTags() {
  const pool = store.loadPool('sources')
  const published = store.readJson(store.dataPath('publish', 'sources.json'), [])
  const pubUrls = new Set((Array.isArray(published) ? published : []).map(o => o.bookSourceUrl))
  const counts = new Map()
  const bump = t => { if (t) counts.set(t, (counts.get(t) || 0) + 1) }
  for (const s of pool) {
    if (!pubUrls.has(s.bookSourceUrl)) continue
    for (const t of sourceTags(s)) bump(String(t))
  }
  return Array.from(counts.entries())
    .filter(([t]) => !/^[\d\s\-._]+$/.test(t)) // 去纯数字/符号噪音标签
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
}

module.exports = { publishAll, exportSources, exportUnverified, exportDiscovery, exportLegadoError, exportRss, exportRules, exportTts, fingerprintTimestamp, stableStringify, contentFingerprint, allocateUpdateTime, loadUpdateLedger, sourceTags, exportByTag, exportByFilter, listPublishedTags }
