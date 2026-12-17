'use strict'
/**
 * 发布产物：把池子里健康的书源/订阅/规则整理成 APP 可直接订阅的稳定 URL。
 * 定案（调研后）：主路径 = hub 发布内网 URL → 手机 Legado APP 直接订阅。
 *   legado-server 的 SSRF 防护拒绝内网目标，故不走 server 订阅这条路。
 *
 * 产物（data/publish/）：
 *   sources.json  书源数组（只含 ok/weak，按 weight 排序）
 *   rss.json      订阅源数组
 *   rules.json    替换规则数组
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

function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex') }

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

function exportRss(pool, ledger, dirty) {
  const ownLedger = ledger || {}
  const ownDirty = dirty || new Set()
  const out = pool
    .filter(s => {
      if (governance.isExcludedFromPublish(s)) return false
      const st = (s._meta && s._meta.rssHealth && s._meta.rssHealth.status) || 'ok'
      return st === 'ok' || st === 'weak'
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
      if (governance.isExcludedFromPublish(r)) return false
      const st = (r._meta && r._meta.ruleHealth && r._meta.ruleHealth.status) || 'ok'
      return st === 'ok' || st === 'weak'
    })
    .map(r => {
      const out = {}
      for (const k of Object.keys(r)) if (k !== '_meta') out[k] = r[k]
      return out
    })
}

/** 生成全部产物，返回 manifest */
function publishAll() {
  store.ensureDirs()
  const pubDir = store.dataPath('publish')
  fs.mkdirSync(pubDir, { recursive: true })

  const ledger = loadUpdateLedger()
  const dirty = new Set()
  const sourcePool = store.loadPool('sources')
  const allSources = exportSources(sourcePool, ledger, dirty)
  const files = {
    'sources.json': allSources,
    'rss.json': exportRss(store.loadPool('subscriptions'), ledger, dirty),
    'rules.json': exportRules(store.loadPool('rules'))
  }

  // 分类订阅：按采集时打好的类别（mediaType / audience）派生独立文件。
  // 复用全量发布已分配好的 lastUpdateTime（不过账本重新分配，避免时间冲突）。
  // 每条源可能同时属于多个分类文件（如 comic + adult），各文件都是全量的一个子集。
  // 用 bookSourceUrl 反查有效分类；已发布数组去掉了 _meta，所以从原池建索引。
  const catByUrl = new Map()
  for (const s of sourcePool) catByUrl.set(s.bookSourceUrl, category.effectiveCategory(s))
  const MEDIA = ['text', 'audio', 'comic', 'video', 'file']
  const AUDS = ['adult', 'female', 'liubei']
  for (const src of allSources) {
    const cls = catByUrl.get(src.bookSourceUrl) || { mediaType: 'text', audience: 'general', tags: [] }
    // 媒体类型订阅：sources-{media}.json
    const mf = `sources-${cls.mediaType}.json`
    ;(files[mf] = files[mf] || []).push(src)
    // 受众订阅：sources-adult.json / sources-female.json / sources-liubei.json（general 进全量即可，不单列）
    if (AUDS.includes(cls.audience)) {
      const af = `sources-${cls.audience}.json`
      ;(files[af] = files[af] || []).push(src)
    }
    // APP 订阅：sources-app-<app>.json（按目标APP/规则方言派生）
    const appFam = (cls.facets && cls.facets.appFamily) || 'unknown'
    if (appFam && appFam !== 'unknown') {
      const pf = `sources-app-${appFam}.json`
      ;(files[pf] = files[pf] || []).push(src)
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
    ...files['rss.json'].map(s => 'rss:' + s.sourceUrl)
  ])
  for (const k of Object.keys(ledger)) if (!liveKeys.has(k)) { delete ledger[k]; dirty.add(k) }
  if (dirty.size) store.atomicWriteJson(path.join(pubDir, 'update-ledger.json'), ledger)
  const generatedAt = new Date().toISOString()
  const fileMeta = {}
  for (const [name, data] of Object.entries(files)) {
    const text = JSON.stringify(data, null, 2)
    store.atomicWriteJson(path.join(pubDir, name), data)
    fileMeta[name] = { sha256: sha(text), size: Buffer.byteLength(text), count: data.length }
  }
  const MEDIA_LABEL = { text: '文本', audio: '有声', comic: '漫画', video: '视频', file: '文件' }
  const AUD_LABEL = { adult: '成人', female: '女频', liubei: '刘备' }
  const APP_LABEL = { legado: '阅读(Legado)', 'legado-js': '阅读JS源', xiangse: '香色闺阁', qread: '轻阅读QRead', yiciyuan: '异次元图源', ifreetime: '爱阅书香', 'legado-compatible': 'Legado兼容', other: '其它', unknown: '未知' }
  const subscribe = {
    'sources.json': { label: '全部书源', kind: 'sources', url: 'sources.json' },
    'rss.json': { label: '全部订阅', kind: 'rss', url: 'rss.json' },
    'rules.json': { label: '替换规则', kind: 'rules', url: 'rules.json' }
  }
  for (const m of MEDIA) if (files[`sources-${m}.json`]) {
    subscribe[`sources-${m}.json`] = { label: MEDIA_LABEL[m] + '书源', kind: 'sources', mediaType: m, audience: '', url: `sources-${m}.json` }
  }
  for (const a of AUDS) if (files[`sources-${a}.json`]) {
    subscribe[`sources-${a}.json`] = { label: AUD_LABEL[a] + '书源', kind: 'sources', mediaType: '', audience: a, url: `sources-${a}.json` }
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
    rules: store.loadPool('rules').filter(governance.isExcludedFromPublish).length
  }
  const manifest = {
    schema_version: 2,
    release_id: generatedAt.replace(/[:.]/g, '-'),
    generated_at: generatedAt,
    subscribe_note: '手机 Legado APP 网络导入/规则订阅这些 URL；内容更新后 lastUpdateTime 递增触发自动拉取。按类别订阅请选对应 URL。',
    files: fileMeta,
    subscribe: subscribe,
    excluded: excluded
  }
  store.atomicWriteJson(path.join(pubDir, 'manifest.json'), manifest)
  pushLog({ module: '发布', level: 'info', msg: `发布完成：书源 ${fileMeta['sources.json'].count} / 订阅 ${fileMeta['rss.json'].count} / 规则 ${fileMeta['rules.json'].count} / 分类订阅 ${Object.keys(subscribe).length - 3} 个` })
  return manifest
}

module.exports = { publishAll, exportSources, exportRss, exportRules, fingerprintTimestamp, stableStringify, contentFingerprint, allocateUpdateTime, loadUpdateLedger }
