'use strict'
/**
 * booksource-hub Web/Docker 外壳（P0~P2 + 三类检测）。
 * 纯 Node http，零 npm 依赖。core 业务模块挂到 REST 路由，日志用 SSE。
 */

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const store = require('../core/store')
const net = require('../core/net')
const log = require('../core/log')
const collector = require('../core/collector')
const dedupe = require('../core/dedupe')
const checker = require('../core/checker')
const checkPlan = require('../core/checkPlan')
const rssChecker = require('../core/rssChecker')
const rssCheckBatch = require('../core/rssCheckBatch')
const ruleChecker = require('../core/ruleChecker')
const publisher = require('../core/publisher')
const scheduler = require('../core/scheduler')
const parser = require('../core/parser')
const category = require('../core/category')
const classifier = require('../core/classifier')
const governance = require('../core/governance')
const legadoReport = require('../core/legadoReport')
const legadoLink = require('../core/legadoLink')
const poolAdmin = require('../core/pool-admin')
const blacklist = require('../core/blacklist')
const discovery = require('../core/discovery')
const facets = require('../core/facets')
const { withLock } = require('../core/lock')
const { sanitizeDetail } = require('../core/privacy')

const PORT = Number(process.env.PORT || 8736)
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 0)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')
const CONFIG_DIR = path.join(__dirname, '..', '..', 'config')
const WEB_DIR = path.join(__dirname, '..', 'web')
const MAX_BODY = 16 * 1024 * 1024
const tagSubCache = new Map() // 动态标签订阅缓存，发布后清空
const filterSubCache = new Map() // 自定义筛选订阅缓存，发布/分类变更后清空

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.woff2': 'font/woff2'
}

store.setDataDir(DATA_DIR)
store.ensureDirs()

// ---------- 配置加载（default + 环境变量覆盖） ----------
function loadConfig() {
  const def = JSON.parse(fs.readFileSync(path.join(CONFIG_DIR, 'config.default.json'), 'utf-8'))
  const userFile = store.dataPath('config.json')
  const user = fs.existsSync(userFile) ? JSON.parse(fs.readFileSync(userFile, 'utf-8')) : {}
  const cfg = deepMerge(def, user)
  // 环境变量覆盖敏感项
  if (process.env.HTTP_PROXY) cfg.collect.proxy = process.env.HTTP_PROXY
  if (process.env.GITHUB_TOKEN) cfg.collect.githubToken = process.env.GITHUB_TOKEN
  if (process.env.LEGADO_PASSWORD) cfg.push.legado.password = process.env.LEGADO_PASSWORD
  if (process.env.ADMIN_PASSWORD) cfg.auth.password = process.env.ADMIN_PASSWORD
  if (process.env.LEGADO_BASE_URL) cfg.push.legado.baseUrl = process.env.LEGADO_BASE_URL
  // 配置里的 proxy → net（采集/测活统一走代理；环境变量 HTTP_PROXY 优先级最高）
  const proxyUrl = process.env.HTTP_PROXY || cfg.collect.proxy || ''
  cfg._proxy = proxyUrl
  net.setProxy(proxyUrl)
  return cfg
}

function deepMerge(a, b) {
  const out = Object.assign({}, a)
  for (const k of Object.keys(b || {})) {
    if (b[k] && typeof b[k] === 'object' && !Array.isArray(b[k])) out[k] = deepMerge(a[k] || {}, b[k])
    else out[k] = b[k]
  }
  return out
}

let cfg = loadConfig()
log.pushLog({ module: '系统', level: 'info', msg: `启动 PORT=${PORT} PUBLIC_PORT=${PUBLIC_PORT} DATA_DIR=${DATA_DIR}` })

// ---------- HTTP 工具 ----------
function send(res, code, obj, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Access-Control-Allow-Origin': '*' })
  if (Buffer.isBuffer(obj)) return res.end(obj)
  res.end(typeof obj === 'string' ? obj : JSON.stringify(obj))
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', c => {
      size += c.length
      if (size > MAX_BODY) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8')
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch (e) { reject(new Error('invalid json')) }
    })
    req.on('error', reject)
  })
}

// ---------- 鉴权（Basic Auth；仅当配置了密码才启用；/publish/* 与 /api/health 永远公开） ----------
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  try { return crypto.timingSafeEqual(ba, bb) } catch (e) { return false }
}
// authCfg 可注入以便离线单测；生产调用只传 req，走模块内 cfg.auth
function checkBasicAuth(req, authCfg) {
  const a = authCfg || (cfg && cfg.auth) || {}
  const needed = !!(a.password)
  if (!needed) return true // 未设密码保持现状，避免升级后把自己锁在外面
  const h = (req && req.headers && req.headers.authorization) || ''
  if (!h.startsWith('Basic ')) return false
  let u = '', p = ''
  try { const s = Buffer.from(h.slice(6), 'base64').toString('utf-8'); const i = s.indexOf(':'); u = s.slice(0, i); p = s.slice(i + 1) } catch (e) { return false }
  return safeEqual(u, a.user || 'admin') && safeEqual(p, a.password)
}
/** 公开路径：手机订阅、健康检查、CORS 预检 */
function isPublicPath(url, method) {
  if (method === 'OPTIONS') return true
  if (url.pathname.startsWith('/publish/')) return true
  if (url.pathname === '/api/health') return true
  if (url.pathname === '/import') return true // 免登录订阅导入落地页（只接受合法 http(s) 订阅地址）
  return false
}

/** discovery 上下文：注入 net/parser/dedupe/classifier 与当前配置 */
function discoveryCtx() {
  return { net, parser, dedupe, classifier, config: cfg.collect }
}

/**
 * 审核通过：把候选 target 抓回 → 解析归一 → 抽样测活 → 去重 → 入正式池。
 * 测活失败不阻断入池，只记入结果（人工已确认，测活交给后续 checkAll）。
 */
async function approveCandidate(c) {
  const timeoutMs = Number(cfg.collect.timeoutMs) || 15000
  let items = []
  try {
    const res = await net.fetchWithTimeout(c.target, { headers: { 'User-Agent': net.UA, Accept: 'application/json,*/*' } }, timeoutMs)
    if (res.ok) {
      const text = await net.readText(res, timeoutMs)
      const parsed = parser.parseSourceList(text)
      items = (parsed.items || []).map(x => parser.normalizeBookSource(x, c.origin || 'discover')).filter(Boolean)
    }
  } catch (e) { return { ok: false, error: '抓取候选失败：' + String(e.message).slice(0, 100) } }
  if (!items.length) return { ok: false, error: '候选未解析出有效书源' }

  // 抽样测活 1 条（best-effort）
  let healthNote = '未测'
  if (cfg.check && cfg.check.enabled !== false) {
    try {
      const r = await checker.checkOne(items[0], cfg.check, null)
      healthNote = (r && r.status) || 'checked'
    } catch (e) { healthNote = '测活异常' }
  }

  // 与现有池去重后入池，继承分类/health
  const pool = store.loadPool('sources')
  const byUrl = new Map(pool.map((s, i) => [s.bookSourceUrl, i]))
  let added = 0, updated = 0, blocked = 0
  for (const it of items) {
    if (blacklist.isBlacklisted(it.bookSourceUrl)) { blocked++; continue } // 黑名单同样拦截候选审批路径
    it._meta = it._meta || {}
    it._meta.origin = c.origin || 'discover'
    const idx = byUrl.get(it.bookSourceUrl)
    if (idx === undefined) { pool.push(it); byUrl.set(it.bookSourceUrl, pool.length - 1); added++ }
    else if (dedupe.better(pool[idx], it) === it) {
      category.inheritManual(it, pool[idx])
      const oldMeta = pool[idx]._meta
      // 与 mergeCollected 一致：替换已验证旧源时继承 health，避免审核通过后被误打回 pending
      if (oldMeta && oldMeta.health && it._meta && !it._meta.health) it._meta.health = oldMeta.health
      if (!it.bookSourceComment && pool[idx].bookSourceComment) it.bookSourceComment = pool[idx].bookSourceComment
      if (oldMeta && oldMeta.originNote && it._meta && !it._meta.originNote) it._meta.originNote = oldMeta.originNote
      pool[idx] = it; updated++
    }
  }
  store.savePool('sources', pool)
  return { ok: true, added, updated, blocked, healthNote, total: pool.length }
}

// ---------- legado 回传后的强制复测（异步队列，串行避免并发抢占） ----------
const legadoRecheckQueue = []
let legadoRecheckRunning = false
function normalizeUrls(body) {
  const list = (body && (body.urls || body.items)) || []
  const out = new Set()
  if (Array.isArray(list)) {
    for (const x of list) {
      if (typeof x === 'string') out.add(legadoLink.urlKey(x))
      else if (x && (x.url || x.bookSourceUrl)) out.add(legadoLink.urlKey(x.url || x.bookSourceUrl))
    }
  }
  return out
}
/** 把 urls 排进强制复测队列：跑 checkAll(force) → 保存池 → 重新发布 */
function queueLegadoRecheck(urls) {
  const set = new Set(urls.map(legadoLink.urlKey))
  legadoRecheckQueue.push(set)
  if (legadoRecheckRunning) return
  legadoRecheckRunning = true
  ;(async () => {
    while (legadoRecheckQueue.length) {
      const want = legadoRecheckQueue.shift()
      try {
        const kw = fs.existsSync(KW_PATH) ? JSON.parse(fs.readFileSync(KW_PATH, 'utf-8')) : {}
        const checkCfg = Object.assign({}, cfg.check, { force: true })
        await withLock('write:all', async () => {
          const pool = store.loadPool('sources')
          const targets = pool.filter(s => want.has(legadoLink.urlKey(s.bookSourceUrl)))
          if (!targets.length) return
          const summary = {}
          await checker.checkAll(targets, checkCfg, kw, (source, result) => {
            summary[result.status] = (summary[result.status] || 0) + 1
            // 复测结果写回 legadoError.recheckAt 便于页面看
            const le = governance.governance(source).legadoError
            if (le) governance.applyGovernance(source, { legadoError: Object.assign({}, le, { status: result.status, recheckAt: Date.now() }) })
          })
          store.savePool('sources', pool)
          try { publisher.publishAll(); tagSubCache.clear(); filterSubCache.clear() } catch (e) {}
          log.pushLog({ module: 'legado回传', level: 'info', msg: `复测 ${targets.length} 条：${JSON.stringify(summary)}` })
        })
      } catch (e) {
        log.pushLog({ module: 'legado回传', level: 'error', msg: '复测失败：' + String(e && e.message || e).slice(0, 120) })
      }
    }
    legadoRecheckRunning = false
  })()
}


// ---------- legado 校验后台拉取任务：单任务串行 + 分批落盘（低内存低 CPU） ----------
const legadoPullState = {
  running: false, taskId: 0, startedAt: 0, finishedAt: 0, keyword: '',
  total: 0, processed: 0, batches: 0, batchErrors: 0,
  failed: 0, strong: 0, weak: 0, marked: 0, suspect: 0, ignored: 0, unmatched: 0,
  done: false, error: ''
}
function pullStatusSnapshot() {
  const s = legadoPullState
  return {
    ok: true, running: s.running, taskId: s.taskId, keyword: s.keyword,
    startedAt: s.startedAt, finishedAt: s.finishedAt,
    total: s.total, processed: s.processed, batches: s.batches, batchErrors: s.batchErrors,
    failed: s.failed, strong: s.strong, weak: s.weak, marked: s.marked, suspect: s.suspect,
    ignored: s.ignored, unmatched: s.unmatched, done: s.done, error: s.error
  }
}
const pullSleep = (ms) => new Promise(r => setTimeout(r, ms))

// ---------- 通用任务进度（采集/测活）：只记状态，不改 withLock 并发逻辑 ----------
const taskState = { module: '', running: false, startedAt: 0, finishedAt: 0, detail: '', done: false, error: '' }
let taskCancelRequested = false
function taskSnapshot() {
  // 契约固定：{ok, task:{module,running,startedAt,detail}}；空闲 module=null、startedAt=0、detail=''
  const running = !!taskState.running
  return {
    ok: true,
    task: {
      module: running ? (taskState.module || null) : null,
      running,
      startedAt: running ? (taskState.startedAt || 0) : 0,
      detail: running ? (taskState.detail || '') : ''
    }
  }
}
function taskBegin(module, detail) {
  Object.assign(taskState, { module, running: true, startedAt: Date.now(), finishedAt: 0, detail: detail || '', done: false, error: '' })
  taskCancelRequested = false
}
function taskEnd(detail, err) {
  taskState.running = false
  taskState.finishedAt = Date.now()
  taskState.done = !err
  taskState.detail = detail || taskState.detail
  taskState.error = err ? String(err && err.message || err).slice(0, 200) : ''
}

// ---------- 档1 变化摘要（只读）：采集时间 + 测活 ok→失效变化，数据不可靠时 available:false ----------
// 正常→失效口径：ok/weak 视为"正常"，只有 dead/invalid 算"真失效"。
// 刻意排除 blocked：blocked=本机测不通（风控/私网/缺网），≠源坏，与前端脚注/徽章口径一致，避免误导用户以为源失效。
const CHANGE_OK = new Set(['ok', 'weak'])
const CHANGE_DEAD = new Set(['dead', 'invalid'])

/**
 * 从 health jsonl 还原"相邻两次同 id 的 ok/weak→真失效(dead/invalid)"变化数；blocked 不计（本机测不了≠源坏）。
 * 行字段见 checker.js:872（id/checkedAt/status）。读不到或无法解析返回 available:false，绝不编造。
 */
function computeChangesSummary(ctx) {
  const c = ctx || {}
  const S = c.store || store
  const F = c.fs || fs
  const P = c.path || path
  const days = Math.max(1, Math.min(90, Number(c.days || 7) || 7))
  // 采集：只有 lastCollect 是真实落盘数据；added/updated 未落盘历史，明确给 null
  let state = {}
  try { state = S.loadState() || {} } catch (e) {}
  const lastCollectAt = Number(state.lastCollect) || 0
  const collect = {
    available: !!lastCollectAt,
    lastCollectAt,
    added: null,   // 未落盘，不虚构
    updated: null,
    reason: lastCollectAt ? '' : '尚无采集记录'
  }
  // 测活变化
  const health = { available: false, okToFailed: 0, sample: [], reason: '' }
  try {
    const dir = S.dataPath('health')
    if (!F.existsSync(dir)) { health.reason = '无健康记录目录'; return { ok: true, collect, health } }
    const cutoff = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10).replace(/-/g, '')
    let files = F.readdirSync(dir).filter(f => /^health-\d{8}\.jsonl$/.test(f)).sort()
    files = files.filter(f => f.slice(7, 15) >= cutoff)
    if (!files.length) { health.reason = '回溯期内无健康记录'; return { ok: true, collect, health } }
    const byId = new Map()
    for (const f of files) {
      let text = ''
      try { text = F.readFileSync(P.join(dir, f), 'utf8') } catch (e) { continue }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch (e) { continue }
        if (!r || typeof r !== 'object') continue
        const id = String(r.id || r.url || '')
        const status = String(r.status || '')
        const at = Number(r.checkedAt) || 0
        if (!id || !status || !at) continue
        const arr = byId.get(id) || []
        arr.push({ at, status })
        byId.set(id, arr)
      }
    }
    let okToFailed = 0
    const sample = []
    for (const [id, arr] of byId) {
      arr.sort((a, b) => a.at - b.at)
      for (let i = 1; i < arr.length; i++) {
        if (CHANGE_OK.has(arr[i - 1].status) && CHANGE_DEAD.has(arr[i].status)) {
          okToFailed++
          if (sample.length < 20) sample.push({ id, from: arr[i - 1].status, to: arr[i].status, at: arr[i].at })
        }
      }
    }
    health.available = true
    health.okToFailed = okToFailed
    health.sample = sample
  } catch (e) {
    health.reason = '健康记录解析失败：' + String(e && e.message || e).slice(0, 80)
  }
  return { ok: true, collect, health }
}

/** 代理健康直观摘要：无代理 none / 全冷却 cooldown / 至少一个可用 ok。纯函数，便于单测。 */
function proxyHealthStatus(proxies) {
  const vals = Object.values(proxies || {})
  return vals.length === 0 ? 'none' : (vals.some(h => h && h.usable !== false) ? 'ok' : 'cooldown')
}

// ---------- 档3 测活证据（只读）：从 health jsonl 取失败/异常行，全部文本经 sanitizeDetail 脱敏 ----------
const EVIDENCE_FAIL_STATUS = new Set(['dead', 'invalid', 'blocked', 'needs_interaction', 'js_error', 'unsupported'])
const EVIDENCE_REASON_LABEL = {
  network: '网络错误', timeout: '请求超时', anti_bot: '反爬拦截', http_5xx: '服务端错误',
  empty_result: '未提取到书单', js_engine_capability: '需 JS 引擎（本机测不了）',
  dns: '域名解析失败', dns_fail: '域名解析失败', private_ip: '私网地址（已拒绝）',
  private_host: '私网地址（已拒绝）', no_url: '无搜索地址', no_rule: '无有效规则',
  read_error: '响应读取失败', redirect_unfollowed: '重定向未跟随', content_empty: '正文为空',
  content_garbled: '正文乱码', content_duplicate: '正文重复', toc_duplicate: '目录重复'
}
/** 递归脱敏：把对象里所有字符串值过 sanitizeDetail（snippet 未脱敏，必须处理） */
function sanitizeEvidenceValue(v) {
  if (typeof v === 'string') return sanitizeDetail(v)
  if (Array.isArray(v)) return v.map(sanitizeEvidenceValue)
  if (v && typeof v === 'object') {
    const out = {}
    for (const k of Object.keys(v)) out[k] = sanitizeEvidenceValue(v[k])
    return out
  }
  return v
}

/**
 * 只读聚合测活证据。返回 {ok,days,total,byReason,byStatus,items,kind:'bookSource'}。
 * 默认只返回失败/异常行（status∈FAIL 或 evidence.failureReason 非空），不含 ok/weak。
 */
function computeHealthEvidence(ctx) {
  const c = ctx || {}
  const S = c.store || store
  const F = c.fs || fs
  const P = c.path || path
  const days = Math.max(1, Math.min(90, Number(c.days || 7) || 7))
  const out = { ok: true, days, kind: 'bookSource', total: 0, byReason: [], byStatus: {}, items: [] }
  try {
    const dir = S.dataPath('health')
    if (!F.existsSync(dir)) return out
    const cutoff = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10).replace(/-/g, '')
    let files = F.readdirSync(dir).filter(f => /^health-\d{8}\.jsonl$/.test(f)).sort()
    files = files.filter(f => f.slice(7, 15) >= cutoff)
    const rows = []
    const reasonCount = new Map()
    for (const f of files) {
      let text = ''
      try { text = F.readFileSync(P.join(dir, f), 'utf8') } catch (e) { continue }
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch (e) { continue }
        if (!r || typeof r !== 'object') continue
        const status = String(r.status || '')
        const reason = sanitizeDetail(String((r.evidence && r.evidence.failureReason) || ''))
        // 默认只看失败/异常：状态在失败集合，或带 failureReason
        if (!EVIDENCE_FAIL_STATUS.has(status) && !reason) continue
        rows.push(r)
        out.byStatus[status] = (out.byStatus[status] || 0) + 1
        if (reason) reasonCount.set(reason, (reasonCount.get(reason) || 0) + 1)
      }
    }
    out.total = rows.length
    out.byReason = Array.from(reasonCount.entries())
      .map(([reason, count]) => ({ reason, label: EVIDENCE_REASON_LABEL[reason] || reason, count }))
      .sort((a, b) => b.count - a.count)
    rows.sort((a, b) => (Number(b.checkedAt) || 0) - (Number(a.checkedAt) || 0))
    out.items = rows.slice(0, 200).map(r => ({
      id: sanitizeDetail(String(r.id || r.url || '')),
      name: sanitizeDetail(String(r.name || '')),
      status: String(r.status || ''),
      checkedAt: Number(r.checkedAt) || 0,
      latencyMs: Number(r.latencyMs) || 0,
      detail: sanitizeDetail(String(r.detail || '')),
      failureReason: sanitizeDetail(String((r.evidence && r.evidence.failureReason) || '')),
      evidence: sanitizeEvidenceValue(r.evidence || null)
    }))
  } catch (e) { out.error = sanitizeDetail(String(e && e.message || e).slice(0, 120)) }
  return out
}

// ---------- 订阅访问统计：内存累加 + 定时落盘（避免每次订阅请求写盘） ----------
const publishAccess = new Map()
const publishAccessFile = store.dataPath('stats', 'publish-access.jsonl')
let publishAccessDirty = false
function recordPublishAccess(name) {
  const k = String(name || 'unknown')
  publishAccess.set(k, (publishAccess.get(k) || 0) + 1)
  publishAccessDirty = true
}
function publishAccessSnapshot() {
  // 契约固定：按次数倒序的 { "<url>": count } 对象（字符串键按插入序保序）
  const out = {}
  for (const [url, count] of Array.from(publishAccess.entries()).sort((a, b) => b[1] - a[1])) out[url] = count
  return out
}
function flushPublishAccess() {
  if (!publishAccessDirty) return
  try {
    fs.mkdirSync(path.dirname(publishAccessFile), { recursive: true })
    const snap = publishAccessSnapshot()
    const lines = Object.keys(snap).map(url => JSON.stringify({ at: Date.now(), url, count: snap[url] }))
    fs.writeFileSync(publishAccessFile, lines.join('\n') + '\n')
    publishAccessDirty = false
  } catch (e) { /* 统计失败不影响订阅服务 */ }
}
// 启动时加载历史累计（取每个 url 最后一次记录的 count 作为基线）
try {
  if (fs.existsSync(publishAccessFile)) {
    for (const line of fs.readFileSync(publishAccessFile, 'utf-8').split('\n')) {
      if (!line.trim()) continue
      try { const o = JSON.parse(line); if (o && o.url) publishAccess.set(o.url, Number(o.count) || 0) } catch (e) {}
    }
  }
} catch (e) {}
setInterval(flushPublishAccess, 30000).unref()
process.on('exit', flushPublishAccess)

async function runLegadoPullTask(opts) {
  const { baseUrl, password, keyword, timeoutMs, batchSize, noRecheck } = opts
  const perBatchTimeout = Math.min(timeoutMs, 60000)
  const post = async (path, payload, headers) => {
    const res = await net.fetchWithTimeout(baseUrl + path, {
      method: 'POST',
      headers: Object.assign({ 'User-Agent': net.UA, Accept: 'application/json, */*', 'Content-Type': 'application/json' }, headers || {}),
      body: JSON.stringify(payload || {})
    }, perBatchTimeout, 'direct')
    const text = await net.readText(res, perBatchTimeout)
    let json = null
    try { json = text ? JSON.parse(text) : null } catch (e) { json = null }
    return { status: res.status, ok: res.ok, headers: res.headers, json }
  }
  try {
    const login = await post('/api/auth/login', { password })
    const csrf = (login.json && (login.json.csrfToken || login.json.csrf_token || login.json.token)) || ''
    if (!login.ok || !csrf) throw new Error('legado-server 登录失败：HTTP ' + login.status)
    const rawCookie = (() => {
      if (login.headers && typeof login.headers.getSetCookie === 'function') {
        return (login.headers.getSetCookie() || []).map(c => String(c).split(';')[0]).filter(Boolean).join('; ')
      }
      const g = login.headers && typeof login.headers.get === 'function' ? login.headers.get('set-cookie') : ''
      return g ? String(g).split(/;\s*(?=[^;=]+=)/).map(c => String(c).split(';')[0]).filter(Boolean).join('; ') : ''
    })()
    const authHeaders = Object.assign({ 'X-CSRF-Token': csrf }, rawCookie ? { Cookie: rawCookie } : {})
    const ids = (opts.ids && opts.ids.length) ? opts.ids.map(String)
      : store.loadPool('sources').map(s => s && s.bookSourceUrl).filter(Boolean)
    legadoPullState.total = ids.length
    legadoPullState.keyword = keyword
    // 任务期间只持有一份池子：每批原地标注、每 10 批落盘一次、结束统一发布，避免反复读写整池
    const taskPool = store.loadPool('sources')
    const recheckUrls = []
    let sinceSave = 0
    for (let i = 0; i < ids.length; i += batchSize) {
      if (!legadoPullState.running) break
      const batch = ids.slice(i, i + batchSize)
      let r
      try {
        r = await post('/api/sources/hub-check', { ids: batch, keyword, timeoutMs: perBatchTimeout }, authHeaders)
      } catch (e) {
        legadoPullState.batchErrors++; await pullSleep(300); continue
      }
      if (!r.ok || !r.json || !Array.isArray(r.json.results)) {
        legadoPullState.batchErrors++; await pullSleep(300); continue
      }
      const applied = legadoLink.applyHubCheck(taskPool, r.json)
      legadoPullState.batches++
      legadoPullState.failed += applied.failed
      legadoPullState.strong += applied.strong
      legadoPullState.weak += applied.weak
      legadoPullState.marked += applied.marked
      legadoPullState.suspect += applied.suspect
      legadoPullState.ignored += applied.ignored
      legadoPullState.unmatched += (applied.unmatched || []).length
      for (const row of applied.rows) {
        if (row.signal === 'strong' && legadoLink.HUB_BAD_STATES.has(row.prevStatus) && recheckUrls.length < 300) recheckUrls.push(row.url)
      }
      legadoPullState.processed += batch.length
      if (++sinceSave % 10 === 0) {
        await withLock('write:all', async () => { store.savePool('sources', taskPool) })
      }
      await pullSleep(200) // 让出 CPU，减轻 legado 端压力
    }
    await withLock('write:all', async () => {
      store.savePool('sources', taskPool)
      try { publisher.publishAll(); tagSubCache.clear(); filterSubCache.clear() } catch (e) {}
    })
    if (!noRecheck && recheckUrls.length) queueLegadoRecheck(recheckUrls)
    log.pushLog({ module: 'legado回传', level: 'info', msg: `后台拉取完成：校验 ${legadoPullState.processed} 条，失败 ${legadoPullState.failed}（强 ${legadoPullState.strong}/弱 ${legadoPullState.weak}）→ 标注 ${legadoPullState.marked}/可疑 ${legadoPullState.suspect}/忽略 ${legadoPullState.ignored}，批次失败 ${legadoPullState.batchErrors}` })
    legadoPullState.done = true
  } catch (e) {
    legadoPullState.error = String(e && e.message || e).slice(0, 200)
    log.pushLog({ module: 'legado回传', level: 'error', msg: '后台拉取失败：' + legadoPullState.error })
  } finally {
    legadoPullState.running = false
    legadoPullState.finishedAt = Date.now()
  }
}

// ---------- 路由 ----------
const routes = {
  'GET /api/health': async () => ({
    ok: true, service: 'booksource-hub', version: '0.1.0',
    port: PORT, uptimeSec: Math.round(process.uptime())
  }),

  'GET /api/stats': async () => {
    const sources = store.loadPool('sources')
    const subs = store.loadPool('subscriptions')
    const rules = store.loadPool('rules')
    const tts = store.loadPool('tts')
    const byStatus = {}
    const byMedia = {}
    const byAudience = {}
    const byCategory = { adult: 0, female: 0, normal: 0 } // 内容分类四选一（全部=sum）
    const byGenre = {}
    const byTag = {}
    for (const s of sources) {
      const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
      byStatus[st] = (byStatus[st] || 0) + 1
      const cls = category.effectiveCategory(s)
      // 内容形态统一走 facets 口径（与内容下拉一致，含视频；不再用老 mediaType 的 998 口径）
      const media = (cls.facets && cls.facets.contentKind) || cls.mediaType || 'text'
      byMedia[media] = (byMedia[media] || 0) + 1
      byAudience[cls.audience] = (byAudience[cls.audience] || 0) + 1
      for (const t of cls.tags) byTag[t] = (byTag[t] || 0) + 1
      // 内容分类：成人/女频可重叠；normal=两者皆否
      const f = cls.facets || {}
      const adult = cls.grade === 'adult' || f.grade === 'adult'
      const female = cls.female === true || f.female === true
      if (adult) byCategory.adult++
      if (female) byCategory.female++
      if (!adult && !female) byCategory.normal++
      for (const g of (cls.genre || f.genre || [])) byGenre[g] = (byGenre[g] || 0) + 1
    }
    return { ok: true, sources: sources.length, subscriptions: subs.length, rules: rules.length, tts: tts.length, byStatus, byMedia, byAudience, byCategory, byGenre, byTag }
  },

  'GET /api/governance/overview': async () => {
    const sources = store.loadPool('sources')
    const trash = store.readJson(store.dataPath('pool', 'trash.json'), [])
    let pending = 0, approved = 0, disabled = 0, blacklisted = 0, failedRecent = 0
    const now = Date.now()
    for (const s of sources) {
      const m = (s._meta && s._meta.manual) || {}
      const h = (s._meta && s._meta.health) || {}
      if ((h.status || 'pending') === 'pending') pending++
      if (m.approved) approved++
      if (m.disabled || s.enabled === false) disabled++
      if (m.blacklisted) blacklisted++
      if (['dead', 'invalid'].includes(h.status) && (h.checkedAt || h.at || 0) && now - (h.checkedAt || h.at) < 24 * 3600 * 1000) failedRecent++
    }
    let published = 0
    let publishedUnknown = false
    let readErr = ''
    try {
      const mfPath = store.dataPath('publish', 'manifest.json')
      const hasFile = fs.existsSync(mfPath)
      const mf = hasFile ? store.readJson(mfPath, null) : null
      const count = mf && mf.files && mf.files['sources.json'] && mf.files['sources.json'].count
      if (hasFile && (typeof count !== 'number' || !Number.isFinite(count))) {
        publishedUnknown = true
        readErr = 'manifest 缺少有效 sources.json.count'
      } else if (typeof count === 'number') {
        published = count
      }
      // 文件不存在视为"尚未发布"，不算错误、不告警
    } catch (e) {
      publishedUnknown = true
      readErr = String((e && e.message) || e).slice(0, 80)
    }
    if (publishedUnknown) {
      log.pushLog({ module: '治理', level: 'warn', msg: '治理总览读取已发布计数失败（' + readErr + '），"已发布"显示为 0 但真实数量未知' })
    }
    return {
      ok: true,
      pending, approved, published, publishedUnknown, disabled, blacklisted,
      trashed: Array.isArray(trash) ? trash.length : 0,
      dedupeGroups: dedupe.domainVariants(sources).length,
      failedRecent,
      total: sources.length
    }
  },

  'GET /api/pool/item': async (req, url) => {
    const kind = url.searchParams.get('kind') || 'sources'
    const id = url.searchParams.get('id') || ''
    if (!poolAdmin.KINDS.includes(kind) || !id) return { ok: false, error: '缺少 kind / id' }
    const key = poolAdmin.keyOf(kind)
    const item = store.loadPool(kind).find(x => String(x[key]) === String(id))
    if (!item) return { ok: false, error: '未找到' }
    const gov = governance.governance(item)
    return { ok: true, item: Object.assign({}, item, { _effective: Object.assign({}, category.effectiveCategory(item), {
      disabled: gov.disabled, blacklisted: gov.blacklisted, quality: gov.quality, note: gov.note,
      approved: gov.approved, resolved: gov.resolved, markedAt: gov.markedAt,
      enabled: item.enabled !== false && item.isEnabled !== false
    }) }) }
  },

  'GET /api/pool': async (req, url) => {
    const kind = url.searchParams.get('kind') || 'sources'
    const q = (url.searchParams.get('q') || '').toLowerCase()
    const type = (url.searchParams.get('type') || '').toLowerCase()      // mediaType: text/audio/comic/video/file
    const tag = (url.searchParams.get('tag') || '').toLowerCase()
    const audience = (url.searchParams.get('audience') || '').toLowerCase() // adult/female/liubei/general
    const status = (url.searchParams.get('status') || '').toLowerCase()
    const excludeStatus = (url.searchParams.get('excludeStatus') || '').split(',').map(x => x.trim()).filter(Boolean) // 默认隐藏的失效态
    const contentKind = (url.searchParams.get('contentKind') || '').toLowerCase()
    const surface = (url.searchParams.get('surface') || '').toLowerCase()
    const site = (url.searchParams.get('site') || '').toLowerCase()
    const catFilter = (url.searchParams.get('category') || '').toLowerCase() // adult/female/normal（内容分类四选一）
    const genre = (url.searchParams.get('genre') || '')                     // 腐向BL/百合GL/同志Gay/言情BG
    let arr = store.loadPool(kind)
    if (q) arr = arr.filter(s => (s.bookSourceName || s.sourceName || s.name || '').toLowerCase().includes(q) || (s.bookSourceUrl || s.sourceUrl || s.url || '').toLowerCase().includes(q))
    if (kind === 'sources' && (type || tag || audience || status || contentKind || surface || site || catFilter || genre || excludeStatus.length)) {
      arr = arr.filter(s => {
        const cls = category.effectiveCategory(s)
        const f = (s._meta && s._meta.facets) || cls.facets || facets.inferFacets(s)
        const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
        if (excludeStatus.length && excludeStatus.includes(st)) return false
        // type 与 contentKind 统一口径：contentKind 优先，旧 manual.mediaType 兜底兼容，二者任一匹配即可
        if (type && f.contentKind !== type && cls.mediaType !== type) return false
        // audience 兼容：请求 liubei/adult 都按成人分级匹配
        if (audience) {
          const want = (audience === 'liubei' || audience === 'adult') ? 'adult' : audience
          const actual = (cls.grade === 'adult' || f.grade === 'adult') ? 'adult' : (cls.audience === 'female' || f.female ? 'female' : 'general')
          if (actual !== want) return false
        }
        if (tag && !cls.tags.some(t => t.toLowerCase() === tag)) return false
        if (status && st !== status) return false
        if (contentKind && f.contentKind !== contentKind) return false
        if (surface) {
          const sf = f.surface || []
          if (surface === 'web') { if (!sf.includes('web') && !sf.includes('desktop')) return false }
          else if (!sf.includes(surface)) return false
        }
        if (site && !facets.siteKey(s).includes(site)) return false
        // 内容分类：adult/female 可重叠；normal=两者皆否
        if (catFilter) {
          const adult = cls.grade === 'adult' || f.grade === 'adult'
          const female = cls.female === true || f.female === true
          if (catFilter === 'adult' && !adult) return false
          else if (catFilter === 'female' && !female) return false
          else if (catFilter === 'normal' && (adult || female)) return false
        }
        if (genre) {
          const gs = cls.genre || f.genre || []
          if (!gs.includes(genre)) return false
        }
        return true
      })
    }
    const limit = Math.min(500, Number(url.searchParams.get('limit') || 100))
    const offset = Number(url.searchParams.get('offset') || 0)
    // 列表瘦身后返回的字段白名单：主键 + 前端列表/治理按钮需要的展示字段。
    // 规则正文/脚本等大字段（rule* / javaScript / jsLib / searchUrl 等）一律不进列表，
    // 单条详情走 /api/pool/item 返回完整对象，编辑抽屉不受影响。
    const LIST_FIELDS = {
      sources: ['bookSourceUrl', 'bookSourceName', 'bookSourceGroup', 'bookSourceType', 'enabled', 'isEnabled', 'bookSourceComment', 'customOrder', 'weight', 'lastUpdateTime'],
      subscriptions: ['sourceUrl', 'sourceName', 'sourceGroup', 'sourceIcon', 'enabled', 'isEnabled'],
      rules: ['pattern', 'name', 'group', 'isEnabled', 'enabled'],
      tts: ['key', 'name', 'url', 'contentType', 'enabled', 'isEnabled', 'lastUpdateTime']
    }
    const listFields = LIST_FIELDS[kind] || ['bookSourceUrl', 'bookSourceName', 'sourceUrl', 'sourceName', 'pattern', 'name', 'url', 'key', 'enabled', 'isEnabled']
    const items = arr.slice(offset, offset + limit).map(s => {
      // 三类统一投影：分类 + 治理字段，前端只读 _effective，不必各自挖 _meta.manual
      const gov = governance.governance(s)
      const slim = {}
      for (const k of listFields) if (k in s) slim[k] = s[k]
      slim._meta = s._meta // 前端质量列/来源/健康/分类字段要用，整块保留
      slim._effective = Object.assign({}, category.effectiveCategory(s), {
        disabled: gov.disabled, blacklisted: gov.blacklisted, quality: gov.quality,
        note: gov.note, approved: gov.approved, resolved: gov.resolved, markedAt: gov.markedAt,
        enabled: s.enabled !== false && s.isEnabled !== false
      })
      return slim
    })
    return { ok: true, total: arr.length, items }
  },

  // ---- 数据清理（备份轮转）----
  'POST /api/maintenance/cleanup': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      const report = store.cleanupData({
        dryRun: !!body.dryRun,
        keepBackups: Number(body.keepBackups) || cfg.collect.keepBackups || 5,
        rawMaxAgeDays: Number(body.rawMaxAgeDays) || cfg.collect.rawMaxAgeDays || 30
      })
      report.logs = log.cleanupLogs(Number(body.logMaxAgeDays) || 7, !!body.dryRun)
      return { ok: true, dryRun: !!body.dryRun, report }
    })
  },

  'POST /api/token/test': async (req) => {
    const body = await readBody(req)
    const token = String(body.token || cfg.collect.githubToken || '').trim()
    if (!token) return { ok: true, result: { ok: false, error: '未填写 Token' } }
    const timeoutMs = Number(body.timeoutMs) || 10000
    try {
      const res = await net.fetchWithTimeout('https://api.github.com/rate_limit', {
        headers: { 'User-Agent': net.UA, Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json' }
      }, timeoutMs)
      if (res.status === 401 || res.status === 403) {
        return { ok: true, result: { ok: false, error: 'Token 无效或权限不足（HTTP ' + res.status + '）' } }
      }
      const j = await res.json()
      const core = j.resources && j.resources.core
      return { ok: true, result: { ok: true, limit: core && core.limit, remaining: core && core.remaining, reset: core && core.reset } }
    } catch (e) {
      return { ok: true, result: { ok: false, error: '验证请求失败：' + String(e.message).slice(0, 120) } }
    }
  },

  // ---- 上游管理（data 覆盖层 CRUD）----
  'GET /api/upstreams': async () => {
    const base = loadDefaultUpstreams()
    const ovFile = store.dataPath('upstreams.json')
    const ov = fs.existsSync(ovFile) ? (store.readJson(ovFile, { upstreams: [] }).upstreams || []) : []
    const ovById = new Map(ov.map(x => [x.id, x]))
    const list = loadUpstreams().map(u => Object.assign({}, u, { _source: ovById.has(u.id) && !ovById.get(u.id)._deleted ? 'data' : 'builtin' }))
    // 质量聚合：按 _meta.source 归因，给每个上游算贡献/已测/状态分布/站点覆盖/最近采集。
    // 只从池子实时算客观数据，判定建议由前端按规则推导（不放主观文字）。
    const pool = store.loadPool('sources')
    const subs = store.loadPool('subscriptions')
    const ttsPool = store.loadPool('tts')
    const agg = new Map() // source -> {contrib, tested, ok, weak, invalid, dead, other, sites:Map<site,count>, lastCollected}
    const blank = () => ({ contrib: 0, tested: 0, ok: 0, weak: 0, invalid: 0, dead: 0, other: 0, sites: new Map(), lastCollected: 0 })
    const ensure = (id) => {
      let a = agg.get(id)
      if (!a) { a = blank(); agg.set(id, a) }
      return a
    }
    const bucket = (st) => (st === 'ok' || st === 'weak' || st === 'invalid' || st === 'dead') ? st : 'other'
    for (const s of pool) {
      const src = s._meta && s._meta.source
      if (!src) continue
      const a = ensure(src)
      a.contrib++
      const h = s._meta.health || {}
      const st = h.status || 'pending'
      if (h.checkedAt) a.tested++
      a[bucket(st)]++
      const site = facets.siteKey(s)
      if (site) a.sites.set(site, (a.sites.get(site) || 0) + 1)
      if (h.checkedAt > a.lastCollected) a.lastCollected = h.checkedAt
    }
    for (const s of subs) {
      const src = s._meta && (s._meta.source || s._meta.origin)
      if (src) ensure(src).contrib++
    }
    // TTS 池：静态配置免测活（无 health），按 _meta.source 归因，只计贡献与站点覆盖
    for (const t of ttsPool) {
      const src = t._meta && t._meta.source
      if (!src) continue
      const a = ensure(src)
      a.contrib++
      const site = facets.siteKey(t) || (() => { try { return new URL(t.url).hostname } catch (e) { return '' } })()
      if (site) a.sites.set(site, (a.sites.get(site) || 0) + 1)
    }
    const state = store.loadState()
    const lastRuns = (state && state.lastRun) || (state && state.lastCollectRuns) || {}
    for (const u of list) {
      const a = agg.get(u.id) || blank()
      const topSites = [...a.sites.entries()].sort((x, y) => y[1] - x[1]).slice(0, 5).map(([k]) => k)
      u.quality = {
        contrib: a.contrib, tested: a.tested,
        ok: a.ok, weak: a.weak, invalid: a.invalid, dead: a.dead, other: a.other,
        siteCount: a.sites.size, topSites,
        lastCollected: a.lastCollected || Number(lastRuns[u.id]) || 0
      }
    }
    return { ok: true, upstreams: list, total: base.length }
  },

  'POST /api/upstreams': async (req) => {
    const body = await readBody(req)
    const u = body.upstream || body
    if (!u || typeof u !== 'object' || !u.id || !String(u.id).trim()) return { ok: false, error: '缺少 id' }
    u.id = String(u.id).trim()
    return withLock('write:all', async () => {
      // 后端兜底：同归一 URL 不同 id 视为重复，拒绝新增；同 id 更新放行。
      const dup = findDuplicateUpstream(loadUpstreams(), u)
      if (dup) return { ok: false, error: '已存在相同地址的上游「' + dup.id + '」，未重复添加' }
      const ovFile = store.dataPath('upstreams.json')
      const ov = fs.existsSync(ovFile) ? (store.readJson(ovFile, { upstreams: [] }).upstreams || []) : []
      const idx = ov.findIndex(x => x.id === u.id)
      if (idx >= 0) ov[idx] = u; else ov.push(u)
      saveUpstreamOverride(ov)
      log.pushLog({ module: '上游', level: 'info', msg: '上游已保存：' + u.id })
      return { ok: true, upstream: u }
    })
  },

  'POST /api/upstreams/delete': async (req) => {
    const body = await readBody(req)
    const id = String(body.id || '').trim()
    if (!id) return { ok: false, error: '缺少 id' }
    return withLock('write:all', async () => {
      const ovFile = store.dataPath('upstreams.json')
      const ov = fs.existsSync(ovFile) ? (store.readJson(ovFile, { upstreams: [] }).upstreams || []) : []
      const isBuiltin = loadDefaultUpstreams().some(x => x.id === id)
      const idx = ov.findIndex(x => x.id === id)
      if (isBuiltin) {
        // 内置项：写一条 _deleted  tombstone 覆盖掉
        const tomb = { id, _deleted: true }
        if (idx >= 0) ov[idx] = tomb; else ov.push(tomb)
      } else if (idx >= 0) ov.splice(idx, 1)
      saveUpstreamOverride(ov)
      log.pushLog({ module: '上游', level: 'info', msg: '上游已删除：' + id })
      return { ok: true }
    })
  },

  // ---- 可插拔采集器 / 候选池 ----
  'GET /api/discover/providers': async () => {
    return { ok: true, providers: discovery.list(), maxTier: Number(cfg.explore && cfg.explore.maxTier) || 1 }
  },

  'POST /api/discover/probe': async (req) => {
    const body = await readBody(req)
    const url = String(body.url || '').trim()
    if (!url) return { ok: false, error: '缺少 url' }
    // 单候选探测固定走 manual 适配器
    const r = await discovery.runById('manual', discoveryCtx(), { url, timeoutMs: Number(body.timeoutMs) || 12000 })
    return r
  },

  'POST /api/discover/run': async (req) => {
    const body = await readBody(req)
    const provider = String(body.provider || '').trim()
    const opts = body.opts || {}
    const info = discovery.list().find(x => x.id === provider)
    if (!info) return { ok: false, error: '未知采集器：' + provider }
    // 分级闸门：maxTier 决定能开到哪一级
    const maxTier = Number(cfg.explore && cfg.explore.maxTier) || 1
    if (info.tier > maxTier) return { ok: false, error: `采集器级别 T${info.tier} 超过当前上限 T${maxTier}（设置→探寻档位可调）` }
    // GitHub 自动发现必须显式开启 + Token
    if (provider === 'github' && !(cfg.explore && cfg.explore.autoDiscover)) {
      return { ok: false, error: 'GitHub 自动发现默认关闭，需在设置中显式开启 autoDiscover' }
    }
    if (provider === 'github' && !String((cfg.collect && cfg.collect.githubToken) || '').trim()) {
      return { ok: false, error: 'GitHub 采集需先配置 Token' }
    }
    return withLock('write:all', async () => {
      return discovery.runById(provider, discoveryCtx(), opts)
    })
  },

  'GET /api/candidates': async () => {
    const cands = discovery.loadCandidates()
    return { ok: true, total: cands.length, items: cands.slice().reverse() }
  },

  'POST /api/candidates/approve': async (req) => {
    const body = await readBody(req)
    const id = String(body.id || '').trim()
    if (!id) return { ok: false, error: '缺少 id' }
    return withLock('write:all', async () => {
      const cands = discovery.loadCandidates()
      const c = cands.find(x => x.id === id)
      if (!c) return { ok: false, error: '候选不存在' }
      const r = await approveCandidate(c)
      if (!r.ok) return r
      // 通过则标记 approved，保留记录供追溯
      c.status = 'approved'; c.approvedAt = Date.now()
      discovery.saveCandidates(cands)
      log.pushLog({ module: '探寻', level: 'info', msg: `候选通过：${c.target} 入池 ${r.added} 条` })
      return { ok: true, ...r }
    })
  },

  'POST /api/candidates/reject': async (req) => {
    const body = await readBody(req)
    const id = String(body.id || '').trim()
    if (!id) return { ok: false, error: '缺少 id' }
    return withLock('write:all', async () => {
      const cands = discovery.loadCandidates()
      const c = cands.find(x => x.id === id)
      if (!c) return { ok: false, error: '候选不存在' }
      c.status = 'rejected'; c.rejectedAt = Date.now()
      discovery.saveCandidates(cands)
      return { ok: true }
    })
  },

  // ---- 分类纠错 ----
  // 注意：路由表为精确匹配，id 从 body 传入（URL 里直接带 http:// 会破坏路径解析）
  'POST /api/pool/category': async (req) => {
    const body = await readBody(req)
    const id = String(body.id || '').trim()
    if (!id) return { ok: false, error: '缺少 id（bookSourceUrl）' }
    // clear 可能在顶层、manual 里，或历史调用方多包了一层；统一拆到最内层真实 manual
    const unwrapped = category.unwrapManual(body)
    const wantClear = unwrapped.clear
    const manual = category.normalizeManual(unwrapped.manual)
    return withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const idx = pool.findIndex(s => s.bookSourceUrl === id)
      if (idx < 0) return { ok: false, error: '未找到书源：' + id }
      pool[idx]._meta = pool[idx]._meta || {}
      if (wantClear) {
        // 只清分类字段，保留治理标注（二者共用 _meta.manual）
        const m = pool[idx]._meta.manual || {}
        for (const f of ['mediaType', 'tags', 'audience']) delete m[f]
        if (m.facets) { delete m.facets.appFamily; if (!Object.keys(m.facets).length) delete m.facets }
        if (!Object.keys(m).length) delete pool[idx]._meta.manual
        else pool[idx]._meta.manual = m
      } else {
        pool[idx]._meta.manual = Object.assign({}, pool[idx]._meta.manual, manual)
      }
      // 人工覆盖后重算落库分面，保证 _meta.facets（appFamily 等）随 manual 即时生效
      pool[idx]._meta.facets = facets.inferFacets(pool[idx])
      store.savePool('sources', pool)
      tagSubCache.clear() // 分类变更会改变动态标签订阅结果
      filterSubCache.clear() // 分类变更会改变自定义筛选订阅结果
      return { ok: true, category: category.effectiveCategory(pool[idx]) }
    })
  },

  // ---- 统一单条管理（三类通用）----
  'POST /api/pool/mark': async (req) => {
    const body = await readBody(req)
    if (!body.id) return { ok: false, error: '缺少 id' }
    return withLock('write:all', async () => {
      store.backupPool('before-mark', cfg.collect.keepBackups)
      const r = poolAdmin.mark(body.kind || 'sources', body.id, body.patch || body)
      return r
    })
  },
  'POST /api/pool/unmark': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      return poolAdmin.unmark(body.kind || 'sources', body.id, body.fields || ['disabled', 'blacklisted', 'quality', 'note'])
    })
  },
  'POST /api/pool/delete': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      store.backupPool('before-delete', cfg.collect.keepBackups)
      return poolAdmin.softDelete(body.kind || 'sources', body.id)
    })
  },
  // 永久拉黑并移除：把该源的域名或精确 URL 加入全局黑名单（拦采集/探寻入库），再从池软删。
  // 用于替代"软删"处理失效源——软删会被下一轮重采复活，黑名单不会。
  'POST /api/pool/blacklist-and-remove': async (req) => {
    const body = await readBody(req)
    const kind = body.kind || 'sources'
    if (!body.id) return { ok: false, error: '缺少 id' }
    return withLock('write:all', async () => {
      store.backupPool('before-blacklist-remove', cfg.collect.keepBackups)
      const key = poolAdmin.keyOf(kind)
      const item = poolAdmin.load(kind).find(s => String(s && s[key]) === String(body.id))
      const url = item ? (item.bookSourceUrl || item.sourceUrl || item.pattern || body.id) : String(body.id)
      const scope = body.scope === 'url' ? 'url' : 'host'
      let rule
      if (scope === 'host') {
        const host = blacklist.hostOf(url)
        if (!host) return { ok: false, error: '无法从 URL 解析域名' }
        rule = blacklist.add('domain', host)
      } else {
        rule = blacklist.add('pattern', String(url)) // 精确 URL 作为 glob pattern
      }
      const del = poolAdmin.softDelete(kind, body.id)
      return { ok: true, scope, rule: rule.value || url, deleted: !!del.ok, error: del.ok ? '' : del.error }
    })
  },
  'GET /api/pool/trash': async () => ({ ok: true, items: poolAdmin.listTrash() }),
  'POST /api/pool/restore': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => poolAdmin.restore(body.trashId))
  },
  'POST /api/pool/add': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      store.backupPool('before-add', cfg.collect.keepBackups)
      return poolAdmin.add(body.kind || 'sources', body.item || body)
    })
  },

  // ---- 链接 / 文件批量导入（抓整批 → 归一 → 交给 mergeCollected 去重入库） ----
  'POST /api/import': async (req) => {
    const body = await readBody(req)
    // 显式 kind 用指定的；auto/未指定则三类都试，靠 normalize* 的天然过滤自动分流
    const kind = String(body.kind || 'auto')
    if (!['auto', 'sources', 'subscriptions', 'rules'].includes(kind)) return { ok: false, error: '未知导入类型：' + kind }
    let text = String(body.text || '')
    const url = String(body.url || '').trim()

    // 链接导入：首跳私网校验（防 SSRF，口径同 checker.js）；fetchWithTimeout 自带重定向私网防护
    if (!text && url) {
      if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只支持 http(s) 链接' }
      let host = ''
      try { host = new URL(url).hostname } catch (e) { return { ok: false, error: '链接格式非法' } }
      try {
        const resolved = await net.resolveHostIps(host)
        if (!resolved.ok || (resolved.ips || []).some(x => net.isPrivateIp(String(x).replace(/^::ffff:/, ''))))
          return { ok: false, error: '目标为内网/回环地址，已拒绝' }
      } catch (e) { return { ok: false, error: '目标地址校验失败：' + String(e.message || e).slice(0, 80) } }
      const timeoutMs = Number(body.timeoutMs) || 15000
      let res
      try {
        res = await net.fetchWithTimeout(url, { headers: { 'User-Agent': net.UA, Accept: 'application/json,*/*' } }, timeoutMs)
      } catch (e) { return { ok: false, error: '抓取失败：' + String(e.message || e).slice(0, 100) } }
      if (!res.ok) return { ok: false, error: '抓取失败：HTTP ' + res.status }
      try { text = await net.readText(res, timeoutMs) }
      catch (e) { return { ok: false, error: '读取响应失败：' + String(e.message || e).slice(0, 100) } }
    }
    if (!text.trim()) return { ok: false, error: '内容为空，请贴链接或选择文件' }

    // 解析（兼容数组/包装对象/JSONL/单对象），链接清单不静默吞
    let parsed
    try { parsed = parser.parseSourceList(text) }
    catch (e) { return { ok: false, error: '解析失败：' + String(e.message || e).slice(0, 100) } }
    const items = parsed.items || []
    if (!items.length) {
      const msg = (parsed.errors && parsed.errors[0]) || '未解析出有效条目'
      return { ok: false, error: msg, urlList: parsed.urlList || [] }
    }

    // 归一 + 类型分流：normalize* 自带类型判据，串不了类
    const norm = { sources: parser.normalizeBookSource, subscriptions: parser.normalizeRssSource, rules: parser.normalizeReplaceRule }
    const kindOf = { sources: 'bookSource', subscriptions: 'rssSource', rules: 'replaceRule' }
    const kinds = kind === 'auto' ? ['sources', 'subscriptions', 'rules'] : [kind]
    const tagged = []
    // auto 模式：每条原始数据只归一一次，命中第一个类型就收下并跳出，避免同一条同时进多个池
    for (const raw of items) {
      let hit = false
      for (const k of kinds) {
        let it = null
        try { it = norm[k](raw, 'import') } catch (e) { /* 单条归一异常跳过，不影响整批 */ }
        if (it) { it._kind = kindOf[k]; tagged.push(it); hit = true; break }
      }
    }
    if (!tagged.length) return { ok: false, error: '没有符合该类型的有效条目', parsed: items.length }

    // 去重入库整段交给现成 mergeCollected（原位替换、继承人工分类/health、黑名单拦截）
    return withLock('write:all', async () => {
      store.backupPool('before-import', cfg.collect.keepBackups)
      // 记录入库前各池长度，用于算"真实新增数"（mergeCollected 返回的是候选数，会虚高）
      const before = {
        sources: store.loadPool('sources').length,
        subscriptions: store.loadPool('subscriptions').length,
        rules: store.loadPool('rules').length
      }
      const r = mergeCollected(tagged)
      const poolKind = tagged.length && tagged[0]._kind === 'rssSource' ? 'subscriptions'
        : tagged.length && tagged[0]._kind === 'replaceRule' ? 'rules' : 'sources'
      return {
        ok: true, kind, parsed: items.length,
        added: r.addedSources, updated: r.updatedSources,
        addedSubscriptions: Math.max(0, store.loadPool('subscriptions').length - before.subscriptions),
        addedRules: Math.max(0, store.loadPool('rules').length - before.rules),
        addedSources: Math.max(0, store.loadPool('sources').length - before.sources),
        skipped: Math.max(0, items.length - tagged.length),
        skippedDuplicates: r.skippedDuplicates || { sources: 0, subscriptions: 0, rules: 0, tts: 0 },
        blocked: r.blockedByBlacklist, errors: parsed.errors || [],
        total: store.loadPool(poolKind).length
      }
    })
  },

  'POST /api/pool/edit': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      return poolAdmin.edit(body.kind || 'sources', body.id, body.fields || {})
    })
  },

  // ---- 黑名单管理 ----
  'GET /api/blacklist': async () => ({ ok: true, ...blacklist.load() }),
  'POST /api/blacklist/add': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => blacklist.add(body.kind || 'domain', body.value))
  },
  'POST /api/blacklist/remove': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => blacklist.remove(body.kind || 'domain', body.value))
  },
  'POST /api/blacklist/test': async (req) => {
    const body = await readBody(req)
    const m = blacklist.match(body.url || '')
    return { ok: true, blocked: !!m, rule: m }
  },

  // ---- 审核放行：对 pending 源串行抽样测活，通过者标 approved 并优先发布 ----
  'POST /api/pool/approve-batch': async (req) => {
    const body = await readBody(req)
    const limit = Math.min(200, Math.max(1, Number(body.limit) || 50))
    if (!cfg.check || cfg.check.enabled === false) return { ok: false, error: '测活未启用' }
    return withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const targets = pool.filter(s => {
        const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
        const m = (s._meta && s._meta.manual) || {}
        return st === 'pending' && !m.approved && !m.disabled && !m.blacklisted && s.enabled !== false
      }).slice(0, limit)
      let checked = 0, approved = 0, failed = 0
      for (const s of targets) {
        try {
          const r = await checker.checkOne(s, cfg.check, null)
          checked++
          s._meta = s._meta || {}
          s._meta.health = r
          if (checker.VERIFIED.has(r.status)) {
            s._meta.manual = s._meta.manual || {}
            s._meta.manual.approved = true
            s._meta.manual.markedAt = Date.now()
            approved++
          } else failed++
        } catch (e) { checked++; failed++ }
      }
      if (targets.length) store.savePool('sources', pool)
      return { ok: true, checked, approved, failed, remaining: pool.filter(s => ((s._meta && s._meta.health && s._meta.health.status) || 'pending') === 'pending').length }
    })
  },

  // ---- 去重人工裁决：同域/同 URL 分组 + 指定保留 ----
  'GET /api/dedupe/review': async () => {
    const pool = store.loadPool('sources')
    const groups = dedupe.domainVariants(pool).map(g => {
      const items = g.urls.map(u => {
        const s = pool.find(x => x.bookSourceUrl === u)
        return { id: u, name: (s && s.bookSourceName) || u, url: u }
      })
      // 建议保留：按 dedupe.better 逐轮选出最优
      let suggested = items[0]
      for (const it of items.slice(1)) {
        const a = pool.find(x => x.bookSourceUrl === suggested.id)
        const b = pool.find(x => x.bookSourceUrl === it.id)
        if (b && dedupe.better(a, b) === b) suggested = it
      }
      return { host: g.host, items, suggested }
    })
    return { ok: true, groups }
  },
  'POST /api/dedupe/resolve': async (req) => {
    const body = await readBody(req)
    const keep = String(body.keep || ''), remove = Array.isArray(body.remove) ? body.remove.map(String) : []
    if (!keep || !remove.length) return { ok: false, error: '缺少 keep / remove' }
    if (remove.includes(keep)) return { ok: false, error: '保留项不能同时出现在删除列表' }
    return withLock('write:all', async () => {
      store.backupPool('before-dedupe', cfg.collect.keepBackups)
      // 删除项软删除进回收站
      for (const id of remove) poolAdmin.softDelete('sources', id)
      // 保留项标记 resolved；不覆盖用户已有备注
      const keptSrc = poolAdmin.load('sources').find(s => s.bookSourceUrl === keep)
      const patch = { resolved: true }
      if (!keptSrc || !(keptSrc._meta && keptSrc._meta.manual && keptSrc._meta.manual.note)) patch.note = '去重保留（已裁决）'
      poolAdmin.mark('sources', keep, patch)
      return { ok: true, kept: keep, removed: remove.length }
    })
  },

  // ---- 自动去重：URL 精确 + 规则指纹完全一致，严格判据不误删 ----
  'POST /api/dedupe/auto': async (req) => {
    const body = await readBody(req)
    const dryRun = !!body.dryRun
    const reportFn = () => {
      const pool = store.loadPool('sources')
      const report = dedupe.autoDedupe(pool)
      return { report, pool }
    }
    if (dryRun) {
      const { report } = reportFn()
      return { ok: true, dryRun: true, report }
    }
    return withLock('write:all', async () => {
      const { report, pool } = reportFn()
      store.backupPool('before-auto-dedupe', cfg.collect.keepBackups)
      // 合并人工标注：用 keepIdx 精确定位（同 URL 多条时不能用 URL 当键）
      for (const g of report.groups) {
        const keep = pool[g.keepIdx]
        if (!keep) continue
        const patch = Object.assign({}, g.inherit)
        if (Object.keys(patch).length) poolAdmin.mark('sources', keep.bookSourceUrl, patch, g.keepIdx)
      }
      // 按数组下标软删除（精确删到具体一条，不会误删同 URL 的保留项）；倒序删避免下标漂移
      const restored = []
      const refs = (report.removeRefs || []).slice().sort((a, b) => b.index - a.index)
      for (const ref of refs) {
        const r = poolAdmin.softDeleteAt('sources', ref.index)
        if (r.ok) restored.push({ url: ref.url, index: ref.index })
      }
      const saved = {
        at: Date.now(), kind: 'auto-dedupe', summary: report.summary,
        groups: report.groups.map(g => ({ key: g.key, type: g.type, keep: g.keep, keepIdx: g.keepIdx, keepName: g.keepName, remove: g.remove, removeIdx: g.removeIdx, reason: g.reason })),
        grayGroups: report.grayGroups || [],
        removeRefs: report.removeRefs || [],
        removeIds: restored.map(x => x.url), removedCount: restored.length
      }
      store.atomicWriteJson(store.dataPath('pool', 'dedupe-report.json'), saved)
      log.pushLog({ module: '去重', level: 'info', msg: `自动去重完成：合并 ${report.summary.groups} 组，删除 ${restored.length} 条（进回收站，可撤销）；灰区 ${report.summary.grayGroups || 0} 组仅标记未删` })
      return { ok: true, dryRun: false, report: saved }
    })
  },

  'GET /api/dedupe/report': async () => {
    const r = store.readJson(store.dataPath('pool', 'dedupe-report.json'), null)
    return { ok: true, report: r }
  },

  // 灰区打标：把去重灰区组的两条源互相标记 suspectedVariant（只标记不删，可撤销）
  'POST /api/dedupe/mark-gray': async (req) => {
    const body = await readBody(req)
    const pairs = Array.isArray(body.pairs) ? body.pairs : []
    if (!pairs.length) return { ok: false, error: '缺少 pairs' }
    return withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const byUrl = new Map(pool.map(s => [s.bookSourceUrl, s]))
      let marked = 0
      for (const p of pairs) {
        const a = byUrl.get(String(p.a || '')), b = byUrl.get(String(p.b || ''))
        if (!a || !b) continue
        const reason = String(p.reason || '').slice(0, 200)
        for (const [src, peer] of [[a, b], [b, a]]) {
          src._meta = src._meta || {}
          src._meta.manual = src._meta.manual || {}
          src._meta.manual.suspectedVariant = { peer: peer.bookSourceUrl, reason, at: Date.now() }
          src._meta.manual.markedAt = Date.now()
          marked++
        }
      }
      if (marked) store.savePool('sources', pool)
      return { ok: true, marked, total: pool.length }
    })
  },

  // 清除灰区标记（撤销/人工裁决后）
  'POST /api/dedupe/clear-gray': async (req) => {
    const body = await readBody(req)
    const urls = Array.isArray(body.urls) ? body.urls.map(String) : []
    if (!urls.length) return { ok: false, error: '缺少 urls' }
    return withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const set = new Set(urls)
      let cleared = 0
      for (const s of pool) {
        const m = s._meta && s._meta.manual
        if (m && set.has(s.bookSourceUrl) && m.suspectedVariant) { delete m.suspectedVariant; cleared++ }
      }
      if (cleared) store.savePool('sources', pool)
      return { ok: true, cleared }
    })
  },

  // 分面分类：按站点聚合的同源多源浏览 + 各面统计
  'GET /api/facets': async (req, url) => {
    const pool = store.loadPool('sources')
    const kind = (url.searchParams.get('kind') || url.searchParams.get('contentKind') || '').toLowerCase()
    const surface = (url.searchParams.get('surface') || '').toLowerCase()
    const site = (url.searchParams.get('site') || '').toLowerCase()
    const app = (url.searchParams.get('app') || '').toLowerCase()
    const status = (url.searchParams.get('status') || '').toLowerCase()
    const excludeStatus = (url.searchParams.get('excludeStatus') || '').split(',').map(x => x.trim()).filter(Boolean)
    const catFilter = (url.searchParams.get('category') || '').toLowerCase()
    const genre = (url.searchParams.get('genre') || '')
    let list = pool
    if (excludeStatus.length) list = list.filter(s => !excludeStatus.includes((s._meta && s._meta.health && s._meta.health.status) || 'pending'))
    // 一次算好分面，避免每个筛选重复推断
    const facetOf = new Map()
    for (const s of pool) facetOf.set(s.bookSourceUrl, facets.inferFacets(s))
    if (app) list = list.filter(s => (facetOf.get(s.bookSourceUrl) || {}).appFamily === app)
    if (kind) list = list.filter(s => (facetOf.get(s.bookSourceUrl) || {}).contentKind === kind)
    if (surface) list = list.filter(s => {
      const sf = (facetOf.get(s.bookSourceUrl) || {}).surface || []
      // desktop 并入 web：都是普通网页抓取
      if (surface === 'web') return sf.includes('web') || sf.includes('desktop')
      return sf.includes(surface)
    })
    if (site) list = list.filter(s => facets.siteKey(s).includes(site))
    if (status) list = list.filter(s => ((s._meta && s._meta.health && s._meta.health.status) || 'pending') === status)
    if (catFilter) list = list.filter(s => {
      const f = facetOf.get(s.bookSourceUrl) || {}
      const adult = f.grade === 'adult'
      const female = !!f.female
      return catFilter === 'adult' ? adult : catFilter === 'female' ? female : (!adult && !female)
    })
    if (genre) list = list.filter(s => (facetOf.get(s.bookSourceUrl) || {}).genre?.includes(genre))
    const groups = facets.groupBySite(list)
    return { ok: true, total: list.length, siteCount: groups.length, groups }
  },

  'GET /api/facets/summary': async () => {
    const pool = store.loadPool('sources')
    return { ok: true, summary: facets.summary(pool) }
  },

  'POST /api/dedupe/undo': async () => {
    return withLock('write:all', async () => {
      const saved = store.readJson(store.dataPath('pool', 'dedupe-report.json'), null)
      if (!saved || !Array.isArray(saved.removeIds)) return { ok: false, error: '没有可撤销的自动去重记录' }
      const trash = store.readJson(store.dataPath('pool', 'trash.json'), [])
      let restored = 0, missing = 0
      for (const id of saved.removeIds) {
        const rec = trash.find(t => t.id === String(id))
        if (!rec) { missing++; continue }
        const rr = poolAdmin.restore(rec.deletedAt)
        if (rr.ok && rr.restored) restored++
      }
      if (restored) {
        try { fs.unlinkSync(store.dataPath('pool', 'dedupe-report.json')) } catch (e) {}
      }
      log.pushLog({ module: '去重', level: 'info', msg: `撤销自动去重：恢复 ${restored} 条，缺失 ${missing} 条` })
      return { ok: true, restored, missing }
    })
  },

  'POST /api/classify/suggest': async (req) => {
    const body = await readBody(req)
    let source = body.source
    if (!source && body.id) {
      source = store.loadPool('sources').find(s => s.bookSourceUrl === decodeURIComponent(body.id))
    }
    if (!source) return { ok: false, error: '未找到书源，或未传 source' }
    const suggestion = await classifier.suggestCategory(source)
    return { ok: true, suggestion: suggestion }
  },

  'POST /api/upstreams/test': async (req) => {
    const body = await readBody(req)
    const u = body.upstream || body
    // dryRun：直接调 collectOne，不写 raw / 不入库
    const state = { cursors: {}, lastRun: {} }
    const r = await collector.collectOne(u, cfg.collect, state, { dryRun: true })
    return { ok: true, result: { ok: r.ok, added: r.added || 0, error: r.error || '', unchanged: !!r.unchanged } }
  },

  'POST /api/mirror/test': async (req) => {
    const body = await readBody(req)
    const sample = String(body.url || 'https://cdn.jsdelivr.net/gh/tickmao/Novel@master/sources/legado/full.json').trim()
    const mirror = body.mirror !== undefined ? body.mirror : cfg.collect.mirror
    const timeoutMs = Number(body.timeoutMs) || 12000
    let channels = []
    if (typeof mirror === 'string') channels = [{ label: '直连原址', value: '' }, { label: '加速通道', value: mirror, type: 'prefix' }]
    else if (Array.isArray(mirror)) channels = [{ label: '直连原址', value: '' }].concat(mirror.filter(m => m && m.value))
    else channels = [{ label: '直连原址', value: '' }]
    const results = []
    for (const ch of channels) {
      const t0 = Date.now()
      const reqUrl = ch.value ? collector.applyMirror(sample, [ch]) : sample
      const one = { label: ch.label || ch.id || '未命名', url: reqUrl.slice(0, 120), ok: false, ms: 0, items: 0, error: '' }
      try {
        const res = await net.fetchWithTimeout(reqUrl, { headers: { 'User-Agent': net.UA, Accept: 'application/json,*/*' } }, timeoutMs)
        one.status = res.status
        const text = await net.readText(res, timeoutMs)
        const t = String(text || '').replace(/^\uFEFF/, '').trim()
        // 正文校验：必须是合法 JSON 数组（书源列表），否则视为 200 拦截页/假活
        try {
          const j = JSON.parse(t)
          if (Array.isArray(j) && j.length > 0 && (j[0].bookSourceUrl || j[0].sourceUrl)) {
            one.ok = res.ok; one.items = j.length
          } else one.error = '正文不是书源数组（疑似拦截页）'
        } catch (e) { one.error = '正文非 JSON（疑似拦截页）' }
      } catch (e) { one.error = String(e.message).slice(0, 100) }
      one.ms = Date.now() - t0
      results.push(one)
    }
    const usable = results.filter(r => r.ok).sort((a, b) => a.ms - b.ms)
    return { ok: true, results, fastest: usable.length ? usable[0].label : '' }
  },

  'POST /api/proxy/test': async (req) => {
    const body = await readBody(req)
    const proxy = String(body.proxy || cfg.collect.proxy || '').trim()
    const target = body.target ? String(body.target) : undefined
    const timeoutMs = Number(body.timeoutMs) || 10000
    const r = await net.testProxy(proxy, target, timeoutMs)
    return { ok: true, result: r }
  },

  'POST /api/collect': async (req) => {
    const body = await readBody(req)
    taskBegin('collect', body && body.upstreamId ? ('上游 ' + body.upstreamId) : '全部上游')
    try {
      return await withLock('write:all', async () => {
        store.backupPool('before-collect', cfg.collect.keepBackups)
        const ups = loadUpstreams().filter(u => !body.upstreamId || u.id === body.upstreamId)
        const state = store.loadState()
        const r = await collector.collectAll(cfg.collect, ups, state, { force: !!body.force })
        const merged = mergeCollected(r.items)
        const summary = summarizeCollect(r.results, merged)
        // 兜底：若 core results 未带 reasons 细分而顶层 summary 带了，补齐（仅补 reasons，added/updated 仍以入池为准）
        if (!Object.keys(summary.skippedReasons).length && r.summary && r.summary.skippedReasons) summary.skippedReasons = Object.assign({}, r.summary.skippedReasons)
        if (!Object.keys(summary.failedReasons).length && r.summary && r.summary.failedReasons) summary.failedReasons = Object.assign({}, r.summary.failedReasons)
        state.lastCollect = Date.now()
        store.saveState(state)
        log.pushLog({ module: '采集', level: 'info', msg: `采集完成：抓到 ${summary.fetched}，新增 ${summary.added}，更新 ${summary.updated}，跳过 ${summary.skipped}，失败 ${summary.failed}` })
        taskEnd(`新增 ${summary.added} / 更新 ${summary.updated}`)
        // 契约第一节：summary 用 fetched/added/updated/skipped/failed；旧扁平字段保留兼容别名
        return { ok: true, results: r.results, summary, ...merged }
      })
    } catch (e) {
      taskEnd('', e)
      throw e
    }
  },

  'POST /api/check': async (req) => {
    const body = await readBody(req)
    taskBegin('check', body.id ? ('单条 ' + body.id) : (body.limit ? ('前 ' + body.limit + ' 条') : '全部书源'))
    try {
      return await withLock('write:all', async () => {
        const all = store.loadPool('sources')
        // 只在选中的子集上测活，但回写必须落到完整池子（避免 limit 切片覆盖整池）
        let targets = all
        if (body.id) targets = targets.filter(s => s.bookSourceUrl === body.id)
        if (body.limit) targets = targets.slice(0, Number(body.limit))
        const kwPath = path.join(CONFIG_DIR, 'keywords.json')
        const kwConfig = fs.existsSync(kwPath) ? JSON.parse(fs.readFileSync(kwPath, 'utf-8')) : {}
        let checked = 0, changed = 0
        const statuses = {}
        // force=强制重测（忽略当日已测与退避）
        const checkCfg = Object.assign({}, cfg.check, body.force ? { force: true } : {})
        if (body.ids && Array.isArray(body.ids)) {
          const idSet = new Set(body.ids)
          targets = targets.filter(s => idSet.has(s.bookSourceUrl))
        }
        taskState.detail = `共 ${targets.length} 条，已测 0`
        const coreSummary = await checker.checkAll(targets, checkCfg, kwConfig, (source, result, didChange) => {
          checked++
          statuses[result.status] = (statuses[result.status] || 0) + 1
          if (didChange) changed++
          if (checked % 20 === 0) taskState.detail = `共 ${targets.length} 条，已测 ${checked}`
        })
        // targets 里的对象引用就是 all 里的同一批对象，checkAll 已原地改好，保存完整 all
        store.savePool('sources', all)
        taskEnd(`已测 ${checked} 条`)
        // 契约第二节：checked + statuses + changed；core 若已返回这些字段则以其为准
        const out = (coreSummary && typeof coreSummary === 'object') ? coreSummary : {}
        return {
          ok: true,
          checked: Number(out.checked != null ? out.checked : checked),
          statuses: out.statuses && typeof out.statuses === 'object' ? out.statuses : statuses,
          changed: Number(out.changed != null ? out.changed : changed),
          summary: out.statuses && typeof out.statuses === 'object' ? out.statuses : statuses // 兼容别名
        }
      })
    } catch (e) {
      taskEnd('', e)
      throw e
    }
  },

  'POST /api/check/rss': async (req) => {
    const body = await readBody(req)
    // 分批：锁外测活、锁内毫秒级合并写回，避免整池 2820 条测活把 write:all 锁握死（管理接口全队列）
    let urls
    if (body.id || body.limit) {
      let targets = store.loadPool('subscriptions')
      if (body.id) targets = targets.filter(s => s.sourceUrl === body.id)
      if (body.limit) targets = targets.slice(0, Number(body.limit))
      urls = targets.map(s => s.sourceUrl).filter(Boolean)
    }
    const r = await rssCheckBatch.runBatched({
      loadPool: () => store.loadPool('subscriptions'),
      savePool: arr => store.savePool('subscriptions', arr),
      withLock: fn => withLock('write:all', fn),
      checkOne: (s, c) => rssChecker.checkRssOne(s, c),
      cfg: cfg.check,
      urls,
      jitterMs: cfg.check.jitterMs
    })
    return { ok: true, checked: r.checked, summary: r.summary, skipped: r.skipped || undefined }
  },

  'POST /api/check/rules': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      const all = store.loadPool('rules')
      let targets = all
      if (body.limit) targets = targets.slice(0, Number(body.limit))
      // 样本可从请求体传（bookName/origin/title/content），无样本则仅语法校验
      const sample = body.sample || null
      let checked = 0
      const summary = {}
      for (const r of targets) {
        let out
        try {
          out = ruleChecker.checkRuleOne(r, sample)
        } catch (e) {
          // 单条规则校验异常只影响自己，不让整批不落库；校验器自身出错应记「测不了」而非误判规则无效
          out = { status: 'uncheckable', detail: sanitizeDetail('规则校验异常: ' + String(e && e.message || e).slice(0, 80)) }
          checked++
          summary[out.status] = (summary[out.status] || 0) + 1
          r._meta = r._meta || {}
          r._meta.ruleHealth = out
          continue
        }
        checked++
        summary[out.status] = (summary[out.status] || 0) + 1
        r._meta = r._meta || {}
        r._meta.ruleHealth = out
      }
      store.savePool('rules', all)
      return { ok: true, checked, summary }
    })
  },

  'POST /api/publish': async (req) => {
    return withLock('write:all', async () => {
      const manifest = publisher.publishAll()
      tagSubCache.clear() // 发布后失效动态标签订阅缓存
      filterSubCache.clear() // 发布后失效自定义筛选订阅缓存
      // 用请求 Host 动态生成订阅 URL：手机用哪个 IP/域名访问，就返回对应的地址
      const rawHost = (req && req.headers && req.headers.host) || `127.0.0.1:${PORT}`
      const host = rawHost.includes(':') && !rawHost.startsWith('[') ? rawHost : `${rawHost}:${PORT}`
      const base = `http://${host}/publish`
      // 从 manifest.subscribe 动态生成全部订阅 URL（含按类型的分类订阅）
      const urls = {}
      const sub = (manifest && manifest.subscribe) || {
        'sources.json': { label: '全部书源', url: 'sources.json' },
        'rss.json': { label: '全部订阅', url: 'rss.json' },
        'rules.json': { label: '替换规则', url: 'rules.json' },
        'manifest.json': { label: '清单', url: 'manifest.json' }
      }
      for (const [name, info] of Object.entries(sub)) urls[name] = `${base}/${info.url}`
      urls.manifest = `${base}/manifest.json`
      return { ok: true, manifest, urls, subscribe: sub }
    })
  },

  // 发布前 diff 预览（只读，不落盘、不进写锁）：契约批次5第二节
  'POST /api/publish/preview': async () => {
    if (typeof computePublishPreview !== 'function') return { ok: false, error: '预览功能不可用' }
    try { return computePublishPreview() }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) } }
  },

  'POST /api/reload-config': async () => {
    cfg = loadConfig()
    applyScheduler()
    return { ok: true, msg: '配置已重载', port: cfg.server.port }
  },

  // ---- legado 报错回传：贴清单 → 标注 → 立即重测 → 剔除发布（闭环）----
  // 输入支持：{ urls:[...] } / { text:"任意文本(含 getBookSources JSON 或 URL 清单)" } / { items:[{url,reason}] } / 纯字符串
  'POST /api/legado/report': async (req) => {
    const body = await readBody(req)
    const input = (body && (body.urls || body.text || body.items)) ? body : (typeof body === 'string' ? body : '')
    const applied = await withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const r = legadoLink.applyReport(pool, input)
      store.savePool('sources', pool)
      // 立即重发布：标注命中的源立刻从主 sources.json 剔除（无需等复测，也不必等 24h 定时）
      if (r.matched > 0) {
        try { publisher.publishAll(); tagSubCache.clear(); filterSubCache.clear() } catch (e) {}
      }
      return r
    })
    // 命中的源立即强制复测（异步，不阻塞本次响应），之后重发布；测试可用 { noRecheck: true } 跳过
    const recheck = !(body && body.noRecheck) && applied.matched > 0
    if (recheck) queueLegadoRecheck(applied.matchedRows.map(r => r.url))
    return {
      ok: true,
      parsed: applied.parsed,
      matched: applied.matched,
      marked: applied.marked,
      unmatched: applied.unmatched.slice(0, 50),
      rows: applied.matchedRows.map(r => ({ url: r.url, name: r.name, index: r.indexes, prevStatus: r.prevStatus, reason: r.reason })),
      recheckQueued: recheck
    }
  },

  // 启动后台拉取：立即返回任务 ID；进度用 GET /api/legado/pull/status 查询
  'POST /api/legado/pull': async (req) => {
    const body = await readBody(req).catch(() => ({}))
    if (legadoPullState.running) return { ok: false, error: '已有拉取任务在进行中', status: pullStatusSnapshot() }
    const lg = (cfg.push && cfg.push.legado) || {}
    const pick = (k) => (body && body[k] !== undefined && body[k] !== null) ? body[k] : (lg[k] || '')
    const baseUrl = String(pick('baseUrl')).trim().replace(/\/+$/, '')
    const password = String(pick('password'))
    if (!baseUrl) return { ok: false, error: '未配置 push.legado.baseUrl（设置页「推送」组）' }
    if (!password) return { ok: false, error: '未配置 push.legado.password（设置页「推送」组）' }
    if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: 'push.legado.baseUrl 需为 http(s) 地址' }
    const keyword = String((body && body.keyword !== undefined && body.keyword !== null ? body.keyword : lg.keyword) || '我的')
    const timeoutMs = Math.min(120000, Math.max(5000, Number((body && body.timeoutMs) || 30000)))
    const batchSize = Math.max(1, Math.min(500, Number(body.batchSize) || 50))
    Object.assign(legadoPullState, {
      running: true, taskId: Date.now(), startedAt: Date.now(), finishedAt: 0, keyword,
      total: 0, processed: 0, batches: 0, batchErrors: 0, failed: 0, strong: 0, weak: 0,
      marked: 0, suspect: 0, ignored: 0, unmatched: 0, done: false, error: ''
    })
    const opts = { baseUrl, password, keyword, timeoutMs, batchSize,
      noRecheck: !!(body && body.noRecheck), ids: (body && Array.isArray(body.ids)) ? body.ids : null }
    setImmediate(() => { runLegadoPullTask(opts).catch(e => {
      legadoPullState.error = String(e && e.message || e).slice(0, 200)
      legadoPullState.running = false
    }) })
    log.pushLog({ module: 'legado回传', level: 'info', msg: `后台拉取已启动 taskId=${legadoPullState.taskId} batchSize=${batchSize}` })
    return { ok: true, started: true, taskId: legadoPullState.taskId, status: pullStatusSnapshot() }
  },

  'GET /api/legado/pull/status': async () => pullStatusSnapshot(),

  // 二期：从手机 legado Web 服务主动拉校验状态（官方新版 /getBookSourceCheckStates）
  // 与 /api/legado/pull（legado-server hub-check 后台任务）不同，这是直连手机 App。
  'POST /api/legado/device/pull': async (req) => {
    const body = await readBody(req).catch(() => ({}))
    const lg = (cfg.push && cfg.push.legado) || {}
    const baseUrl = String((body && body.baseUrl) || lg.deviceBaseUrl || '').trim().replace(/\/+$/, '')
    const token = String((body && body.token) || lg.deviceToken || '')
    const timeoutMs = Math.min(60000, Math.max(5000, Number((body && body.timeoutMs) || 15000)))
    if (!baseUrl) return { ok: false, error: '未配置手机 legado 地址（设置页「推送」组 → 手机 legado 地址）' }
    if (!/^https?:\/\//i.test(baseUrl)) return { ok: false, error: '手机 legado 地址需为 http(s) 地址（如 http://192.168.1.x:1122）' }
    let res, json
    try {
      const headers = { 'User-Agent': net.UA, Accept: 'application/json, */*' }
      if (token) headers['X-Legado-Token'] = token
      res = await net.fetchWithTimeout(baseUrl + '/getBookSourceCheckStates', { method: 'GET', headers }, timeoutMs, 'direct')
      const text = await net.readText(res, timeoutMs)
      if (!res.ok) return { ok: false, error: '手机 legado 拉取失败：HTTP ' + res.status }
      try { json = text ? JSON.parse(text) : null } catch (e) { return { ok: false, error: '手机 legado 返回不是合法 JSON' } }
      if (!json || typeof json !== 'object') return { ok: false, error: '手机 legado 返回内容为空或格式异常' }
      // 官方新版 web API 用 isSuccess/errorMsg 表示业务错误（HTTP 仍是 200），token 错时尤其如此
      if (json.isSuccess === false) {
        return { ok: false, error: '手机 legado 拒绝：' + String(json.errorMsg || '鉴权失败/请求被拒').slice(0, 120) }
      }
    } catch (e) {
      return { ok: false, error: '手机 legado 拉取失败：' + String(e && e.message || e).slice(0, 120) }
    }
    const protectDays = Number(lg.passedProtectDays) > 0 ? Number(lg.passedProtectDays)
      : (Number((body && body.passedProtectDays)) > 0 ? Number(body.passedProtectDays) : 7)
    const applied = await withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      const failed = legadoLink.applyReport(pool, json)       // FAILED → legadoError 标注
      const passed = legadoLink.applyPassed(pool, json, { protectDays }) // PASSED → 回填 ok + 撤坏标 + 保护期
      store.savePool('sources', pool)
      if (failed.matched > 0 || passed.applied > 0 || passed.cleared > 0) {
        try { publisher.publishAll(); tagSubCache.clear(); filterSubCache.clear() } catch (e) {}
      }
      return { failed, passed }
    })
    // 只把 FAILED 排队复测；PASSED 绝不进 recheck（否则 force 复测会把它测回退）
    const recheck = !(body && body.noRecheck) && applied.failed.matched > 0
    if (recheck) queueLegadoRecheck(applied.failed.matchedRows.map(r => r.url))
    log.pushLog({ module: 'legado回传', level: 'info', msg: `手机主动拉：FAILED 解析 ${applied.failed.parsed}/标注 ${applied.failed.marked}；PASSED 解析 ${applied.passed.parsed}/回填 ${applied.passed.applied}/撤坏标 ${applied.passed.cleared}` })
    return {
      ok: true,
      parsed: applied.failed.parsed, matched: applied.failed.matched, marked: applied.failed.marked,
      passedParsed: applied.passed.parsed,
      passed: applied.passed.applied,
      passedSkipped: applied.passed.skipped,
      cleared: applied.passed.cleared,
      protectedUntil: applied.passed.protectedUntil,
      unmatched: applied.failed.unmatched.concat(applied.passed.unmatched).slice(0, 50),
      rows: applied.failed.matchedRows.map(r => ({ url: r.url, name: r.name, prevStatus: r.prevStatus, reason: r.reason })),
      recheckQueued: recheck
    }
  },

  // 查看当前被 legado 报错标注的源（已从 sources.json 剔除），供页面/手机端待删清单
  'GET /api/legado/errors': async () => {
    const pool = store.loadPool('sources')
    const items = legadoLink.listMarked(pool)
    return { ok: true, total: items.length, items }
  },

  // 清除标注（恢复发布）：body { urls:[...] } 或 { all:true }
  'POST /api/legado/clear': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      const pool = store.loadPool('sources')
      let n = 0
      for (const s of pool) {
        const le = governance.governance(s).legadoError
        if (!le) continue
        if (body && body.all === true || (normalizeUrls(body) ).has(legadoLink.urlKey(s.bookSourceUrl))) {
          governance.clearGovernance(s, 'legadoError')
          n++
        }
      }
      store.savePool('sources', pool)
      if (n > 0) { try { publisher.publishAll(); tagSubCache.clear(); filterSubCache.clear() } catch (e) {} }
      return { ok: true, cleared: n }
    })
  },

  // 返回合并后的当前配置（敏感项打码），供设置页回填
  'GET /api/config': async () => {
    const masked = JSON.parse(JSON.stringify(cfg))
    const mask = o => {
      if (!o || typeof o !== 'object') return
      for (const k of Object.keys(o)) {
        if (/password|token|secret/i.test(k)) { if (o[k]) o[k] = '********'; continue }
        if (typeof o[k] === 'object') mask(o[k])
      }
    }
    delete masked._proxy
    mask(masked)
    return { ok: true, config: masked }
  },

  // 接收配置补丁，深合并进用户覆盖层 data/config.json，随后热重载
  'POST /api/config': async (req) => {
    const body = await readBody(req)
    let patch = body && body.config ? body.config : body
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: '配置格式错误' }
    // 敏感字段若为脱敏占位 ********，跳过不写回（防止直接调 API 把真密码/token 覆盖成星号）
    const stripMasked = (o) => {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return
      for (const k of Object.keys(o)) {
        if (/password|token|secret/i.test(k) && o[k] === '********') { delete o[k]; continue }
        if (o[k] && typeof o[k] === 'object') stripMasked(o[k])
      }
    }
    patch = JSON.parse(JSON.stringify(patch)) // 不改调用方对象
    stripMasked(patch)
    const userFile = store.dataPath('config.json')
    const user = fs.existsSync(userFile) ? JSON.parse(fs.readFileSync(userFile, 'utf-8')) : {}
    const merged = deepMerge(user, patch)
    store.atomicWriteJson(userFile, merged)
    cfg = loadConfig()
    applyScheduler()
    log.pushLog({ module: '设置', level: 'info', msg: '配置已保存并重载' })
    return { ok: true, msg: '配置已保存并重载' }
  },

  'GET /api/logs': async (req, url) => {
    const n = Number(url.searchParams.get('n') || 200)
    const level = url.searchParams.get('level') || ''
    // disk=1 读磁盘历史（按天 jsonl）；默认仍读内存环形缓冲，兼容现有前端
    if (url.searchParams.get('disk') === '1') {
      return { ok: true, source: 'disk', disk: log.diskStatus(), items: log.readLogFiles({ n, level, days: Number(url.searchParams.get('days') || 1) }) }
    }
    return { ok: true, source: 'memory', disk: log.diskStatus(), items: log.listLogs(n, level) }
  },

  // 测试 webhook 推送（设置页"测试推送"按钮）。密钥不回传，detail 由 notify 内部脱敏。
  'POST /api/notify/test': async () => {
    let notify
    try { notify = require('../core/notify') } catch (e) { return { ok: false, error: '通知模块不可用：' + String(e && e.message || e).slice(0, 80) } }
    try {
      const r = await notify.testNotify(cfg)
      return { ok: !!(r && r.ok !== false), detail: (r && r.detail) || r }
    } catch (e) {
      return { ok: false, error: String(e && e.message || e).slice(0, 200) }
    }
  },

  // 投稿/入库趋势聚合（只读）。days 默认 7，上限 90。
  'GET /api/trend': async (req, url) => {
    let trend
    try { trend = require('../core/trend') } catch (e) { return { ok: false, error: '趋势模块不可用：' + String(e && e.message || e).slice(0, 80) } }
    const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days') || 7) || 7))
    try { return Object.assign({ ok: true, days }, trend.getTrend(days)) }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) } }
  },

  // 备份列表（只读）
  'GET /api/backup/list': async () => {
    if (typeof store.listBackups !== 'function') return { ok: false, error: '备份模块不可用' }
    try { return { ok: true, backups: store.listBackups() || [] } }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) } }
  },

  // 恢复备份（覆盖池子，高风险）：写锁 + 鉴权由统一入口保证
  'POST /api/backup/restore': async (req) => {
    if (typeof store.restoreBackup !== 'function') return { ok: false, error: '备份模块不可用' }
    const body = await readBody(req).catch(() => ({}))
    const file = body && body.file
    if (!file || typeof file !== 'string') return { ok: false, error: '缺少 file 参数' }
    return withLock('write:all', async () => {
      try {
        const r = store.restoreBackup(file)
        return { ok: !!(r && r.ok !== false), kind: r && r.kind, restored: r && r.restored, error: r && r.error }
      } catch (e) {
        const msg = String(e && e.message || e)
        // 路径穿越/文件不存在等明确拒绝；分发器统一返回 200 + ok:false，error 带原因供前端识别
        return { ok: false, error: msg.slice(0, 200) }
      }
    })
  },

  // 整包导出四个池（浏览器下载）。sources 6000+ 条，响应较大，直接写流并带下载头。
  'GET /api/backup/export': async (req, url, res) => {
    const pools = {}
    for (const k of ['sources', 'subscriptions', 'rules', 'tts']) pools[k] = store.loadPool(k)
    const payload = JSON.stringify({ ok: true, exportedAt: Date.now(), pools })
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="booksource-backup.json"',
      'Access-Control-Allow-Origin': '*'
    })
    res.end(payload)
  },

  // 通用任务进度（只读）：采集/测活当前状态
  'GET /api/task/status': async () => taskSnapshot(),

  // 档1 变化摘要（只读）：本轮采集时间 + 测活 ok→失效变化；数据不可靠时对应 available:false
  'GET /api/changes/summary': async () => {
    try { return computeChangesSummary() }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) } }
  },

  // 档3 测活证据（只读）：供日志页折叠区展示；默认只返回失败/异常行，文本全脱敏
  'GET /api/health/evidence': async (req, url) => {
    const days = Math.max(1, Math.min(90, Number(url.searchParams.get('days') || 7) || 7))
    try { return computeHealthEvidence({ days }) }
    catch (e) { return { ok: false, error: String(e && e.message || e).slice(0, 200) } }
  },

  // 代理/通道健康快照（只读）：契约第三、四节，供前端与排查用；core 未导出时优雅降级
  'GET /api/proxy/health': async () => {
    const proxies = typeof net.getProxyHealth === 'function' ? net.getProxyHealth() : {}
    const channels = typeof net.getChannelStats === 'function' ? net.getChannelStats() : null
    const preferred = typeof net.getPreferredChannel === 'function' ? net.getPreferredChannel() : null
    const status = proxyHealthStatus(proxies)
    return { ok: true, status, proxies, channels, preferred }
  },

  // 协作式取消：collectAll/checkAll 无中断钩子，当前只记录请求，不硬杀任务
  'POST /api/task/cancel': async () => {
    if (!taskState.running) return { ok: false, msg: '当前没有运行中的任务' }
    taskCancelRequested = true
    return { ok: false, msg: '当前任务不支持中断' }
  },

  // 订阅访问统计（只读）：契约 {ok:true, stats:{url:count}}，按次数倒序
  'GET /api/stats/publish-access': async () => ({ ok: true, stats: publishAccessSnapshot() })
}

/** 读取上游：config 默认（只读基线） + data/upstreams.json 覆盖层（按 id 合并，data 优先） */
function loadDefaultUpstreams() {
  const f = path.join(CONFIG_DIR, 'upstreams.json')
  try { return JSON.parse(fs.readFileSync(f, 'utf-8')).upstreams || [] }
  catch (e) { return [] }
}
/**
 * 订阅源去重键：去协议头、去开头 www.、去尾部 /、host 小写，保留 path/query（RSS 的 rss 参数不能丢）。
 * 只用于判重，不改写入库的 sourceUrl（与书源"归一判重、原值入库"一致）。非法/空返回 ''（兜底放行）。
 */
function rssKey(url) {
  try {
    if (!url || typeof url !== 'string') return ''
    const x = new URL(url)
    const host = x.hostname.toLowerCase().replace(/^www\./, '')
    const path = x.pathname.replace(/\/+$/, '')
    return host + path + x.search
  } catch (e) { return '' }
}

/** 上游 URL 归一（前后端统一口径）：协议小写、host 去 www. 小写、path 去尾斜杠、忽略 query/hash、保留 port。非法/空返回 ''。 */
function normalizeUpstreamUrl(u) {
  try {
    if (!u || typeof u !== 'string') return ''
    const x = new URL(u)
    const proto = x.protocol.toLowerCase()
    const host = x.hostname.toLowerCase().replace(/^www\./, '')
    const port = x.port ? ':' + x.port : ''
    let path = x.pathname.replace(/\/+$/, '')
    if (!path) path = ''
    return proto + '//' + host + port + path
  } catch (e) { return '' }
}

/** 上游重复检测（纯函数）：全集里找与 u 同归一 URL 且 id 不同的上游；归一后为空或非法 URL 返回 null。 */
function findDuplicateUpstream(list, u) {
  const norm = normalizeUpstreamUrl(u && u.url)
  if (!norm) return null
  return (list || []).find(x => x.id !== u.id && normalizeUpstreamUrl(x.url) === norm) || null
}

function loadUpstreams() {
  const base = loadDefaultUpstreams()
  const ovFile = store.dataPath('upstreams.json')
  const ov = fs.existsSync(ovFile) ? store.readJson(ovFile, { upstreams: [] }) : { upstreams: [] }
  const override = Array.isArray(ov) ? ov : (ov.upstreams || [])
  const byId = new Map()
  for (const u of base) byId.set(u.id, u)
  const deleted = new Set()
  for (const u of override) {
    if (u._deleted) { deleted.add(u.id); byId.delete(u.id); continue }
    byId.set(u.id, u) // data 覆盖层整条替换同 id（同 id 更新，新 id 追加）
  }
  return Array.from(byId.values())
}

/** 写入 data 覆盖层（整份存），供 CRUD 复用 */
function saveUpstreamOverride(list) {
  store.atomicWriteJson(store.dataPath('upstreams.json'), { upstreams: list })
}

// ---------- 调度器（模块级，供配置热重建） ----------
let sch = null
const KW_PATH = path.join(CONFIG_DIR, 'keywords.json')

/** 构造定时任务集合；每个任务体都包进 write:all 锁，与手动 API 串行，避免并发覆盖池子 */
function buildSchedulerTasks() {
  return {
    collect: async () => withLock('write:all', async () => {
      store.backupPool('scheduled-collect', cfg.collect.keepBackups)
      const state = store.loadState()
      const r = await collector.collectAll(cfg.collect, loadUpstreams(), state)
      mergeCollected(r.items)
      state.lastCollect = Date.now()
      store.saveState(state)
    }),
    check: async () => withLock('write:all', async () => {
      const kw = fs.existsSync(KW_PATH) ? JSON.parse(fs.readFileSync(KW_PATH, 'utf-8')) : {}
      const pool = store.loadPool('sources')
      await checker.checkAll(pool, cfg.check, kw)
      store.savePool('sources', pool)
    }),
    // 分批自动测活：checkPlan 选源+领取 → checkAll 实测 → 保存完整池。
    // 双层开关由 applyScheduler/intervals 控制；这里用 force 跳过 checkAll 当日去重（TTL/退避已在 checkPlan 判定）。
    autoCheck: async () => withLock('write:all', async () => {
      const ac = cfg.check.autoCheck || {}
      const pool = store.loadPool('sources')
      const targets = checkPlan.selectCheckTargets(pool, ac, Date.now())
      if (!targets.length) { log.pushLog({ module: '自动测活', level: 'info', msg: '本批无到期源，跳过' }); return }
      const cooldownMs = (Number(ac.claimCooldownHours) > 0 ? Number(ac.claimCooldownHours) : 24) * 3600000
      checkPlan.markClaimed(targets, Date.now(), cooldownMs)
      const kw = fs.existsSync(KW_PATH) ? JSON.parse(fs.readFileSync(KW_PATH, 'utf-8')) : {}
      const checkCfg = Object.assign({}, cfg.check, { force: true })
      const summary = {}
      await checker.checkAll(targets, checkCfg, kw, (source, result) => {
        summary[result.status] = (summary[result.status] || 0) + 1
      })
      store.savePool('sources', pool)
      log.pushLog({ module: '自动测活', level: 'info', msg: `本批 ${targets.length} 条：${JSON.stringify(summary)}` })
    }),
    // 订阅测活：分批 + 锁外测活/锁内短写回（原整池串行持 write:all 20+ 分钟，堵死全部写接口）
    // 方案B：定时任务按 TTL/配额/每域限速只测到期的一批（check.rssAuto）；手动按钮仍全池。
    checkRss: async () => {
      const rc = (cfg.check && cfg.check.rssAuto) || {}
      if (rc.enabled) {
        const r = await rssCheckBatch.runAutoCheckBatch({
          loadPool: () => store.loadPool('subscriptions'),
          savePool: arr => store.savePool('subscriptions', arr),
          withLock: fn => withLock('write:all', fn),
          checkOne: (s, c) => rssChecker.checkRssOne(s, c),
          cfg: cfg.check,
          rssAuto: rc
        })
        if (r.skipped === 'inflight') log.pushLog({ module: '订阅测活', level: 'info', msg: '已有测活在跑，本轮跳过（未领取、不改 nextCheckAt）' })
        else log.pushLog({ module: '订阅测活', level: 'info', msg: r.picked ? `本批 ${r.picked} 条：${JSON.stringify(r.summary || {})}` : '本批无到期订阅源，跳过' })
        // 返回值给调度器：picked 为本轮到期/领取数，用于自适应间隔（选满=还有积压→缩短；0=空闲→拉长）
        return { picked: r.picked || 0, checked: r.checked || 0, skipped: r.skipped || undefined }
      }
      await rssCheckBatch.runBatched({
        loadPool: () => store.loadPool('subscriptions'),
        savePool: arr => store.savePool('subscriptions', arr),
        withLock: fn => withLock('write:all', fn),
        checkOne: (s, c) => rssChecker.checkRssOne(s, c),
        cfg: cfg.check
      })
    },
    publish: async () => withLock('write:all', async () => { publisher.publishAll() })
  }
}

function buildSchedulerIntervals() {
  const ac = cfg.check.autoCheck || {}
  const rc = cfg.check.rssAuto || {}
  return {
    collect: cfg.collect.intervalHours,
    check: cfg.check.intervalHours,
    autoCheck: ac.enabled ? (Number(ac.intervalHours) || 8) : 0, // 双层开关：autoCheck.enabled 关则不调度
    // 订阅测活：rssAuto.enabled（方案B 只测到期一批）时用 rssAuto.intervalHours 的批间隔，否则沿用 scheduler 的整池间隔
    checkRss: rc.enabled ? (Number(rc.intervalHours) || 4) : cfg.scheduler.checkRssIntervalHours,
    publish: cfg.scheduler.publishIntervalHours
  }
}

/** 按当前 cfg 应用调度：关闭则停，开启则启动或热重建 */
function applyScheduler() {
  const enabled = !!(cfg.scheduler && cfg.scheduler.enabled)
  if (!enabled) {
    if (sch) { sch.stop(); log.pushLog({ module: '调度', level: 'info', msg: '定时调度已关闭' }) }
    return
  }
  // 自适应间隔：只给 checkRss（订阅测活）开——按本轮到期量调下一次间隔
  const rc = (cfg.check && cfg.check.rssAuto) || {}
  const adaptive = rc.enabled ? {
    checkRss: {
      enabled: rc.adaptive === true,
      batchSize: Number(rc.batchSize) || 100,
      minHours: Number(rc.adaptiveMinHours) || 1,
      maxHours: Number(rc.adaptiveMaxHours) || 12
    }
  } : {}
  if (!sch) {
    // 契约第三节：代理健康用 net 真数据（连续失败冷却/恢复），typeof 守卫做降级
    const proxyHealthy = (typeof net.getProxyHealth === 'function')
      ? () => {
        const health = net.getProxyHealth() || {}
        return Object.values(health).some(h => h && h.usable !== false)
      }
      : () => !!(net.getProxy && net.getProxy())
    sch = scheduler.createScheduler(store, cfg, { proxyHealthy, adaptive })
    sch.start(buildSchedulerTasks(), buildSchedulerIntervals())
    log.pushLog({ module: '调度', level: 'info', msg: '定时调度已启用' })
  } else {
    sch.reconfigure(buildSchedulerTasks(), buildSchedulerIntervals(), adaptive)
  }
}

/** 把采集结果按类型去重合并入三个池子（/api/collect 与定时采集共用） */
function mergeCollected(items, ctx) {
  const S = (ctx && ctx.store) || store
  const pool = S.loadPool('sources')
  let addedSources = 0, updatedSources = 0, skippedSource = 0
  const subItems = [], ruleItems = [], ttsItems = [], sourceItems = []
  let blockedByBlacklist = 0
  for (const it of items || []) {
    // 黑名单拦截：命中的候选直接丢弃，不进任何池
    const u = (it && (it.bookSourceUrl || it.sourceUrl)) || ''
    if (u && blacklist.isBlacklisted(u)) { blockedByBlacklist++; continue }
    if (it._kind === 'rssSource') { subItems.push(it); continue }
    if (it._kind === 'replaceRule') { ruleItems.push(it); continue }
    if (it._kind === 'tts') { ttsItems.push(it); continue }
    sourceItems.push(it)
  }
  // 一次性批量去重：采集项之间先按 better 合并，再按 sourceKey（归一 URL + contentKind）与现有池比较。
  // 关键：池里已有同 sourceKey 的项只做"原位替换"，绝不 push，否则产生重复条目、统计虚高。
  if (sourceItems.length) {
    const byKey = new Map()
    for (let i = 0; i < pool.length; i++) if (pool[i].bookSourceUrl) byKey.set(dedupe.sourceKey(pool[i]), i)
    const pending = new Map()
    for (const it of sourceItems) {
      if (!it.bookSourceUrl) continue
      const key = dedupe.sourceKey(it)
      const prev = pending.get(key)
      pending.set(key, prev ? dedupe.better(prev, it) : it)
    }
    for (const [key, item] of pending) {
      const idx = byKey.get(key)
      if (idx === undefined) {
        pool.push(item)
        byKey.set(key, pool.length - 1)
        addedSources++
      } else if (dedupe.better(pool[idx], item) === item) {
        // 采到的更好 → 原位替换；继承旧测活状态（内容指纹变了会被版本保护自动重测）
        const oldMeta = pool[idx]._meta
        if (oldMeta && oldMeta.health && item._meta && !item._meta.health) item._meta.health = oldMeta.health
        // 继承人工分类，重采不冲掉用户改过的类别
        category.inheritManual(item, pool[idx])
        // 保留原说明：新源没带 comment/originNote 时沿用旧值，避免同站多源用途说明丢失
        if (!item.bookSourceComment && pool[idx].bookSourceComment) item.bookSourceComment = pool[idx].bookSourceComment
        if (oldMeta && oldMeta.originNote && item._meta && !item._meta.originNote) item._meta.originNote = oldMeta.originNote
        pool[idx] = item
        updatedSources++
      } else skippedSource++ // 池里的更好 → 保留原样（契约 skipped.duplicate）
    }
  }
  S.savePool('sources', pool)
  let dupSubs = 0, dupRules = 0, dupTts = 0
  if (subItems.length) {
    const cur = S.loadPool('subscriptions')
    const seen = new Set()
    for (const x of cur) { const k = rssKey(x.sourceUrl); if (k) seen.add(k) }
    for (const s of subItems) {
      const k = rssKey(s.sourceUrl)
      if (k && seen.has(k)) { dupSubs++; continue }
      cur.push(s) // 原值入库：归一只用于判重，不改 sourceUrl
      if (k) seen.add(k)
    }
    S.savePool('subscriptions', cur)
  }
  if (ruleItems.length) {
    const cur = S.loadPool('rules')
    const seen = new Set(cur.map(x => x.name + '|' + x.pattern))
    for (const r of ruleItems) { const k = r.name + '|' + r.pattern; if (seen.has(k)) { dupRules++; continue } cur.push(r); seen.add(k) }
    S.savePool('rules', cur)
  }
  if (ttsItems.length) {
    const cur = S.loadPool('tts')
    const seen = new Set(cur.map(x => x.key))
    for (const t of ttsItems) { if (seen.has(t.key)) { dupTts++; continue } cur.push(t); seen.add(t.key) }
    S.savePool('tts', cur)
  }
  const skippedDuplicates = { sources: skippedSource, subscriptions: dupSubs, rules: dupRules, tts: dupTts }
  return { fetched: sourceItems.length + subItems.length + ruleItems.length + ttsItems.length, added: addedSources, updated: updatedSources, skipped: { duplicate: skippedSource, filtered: blockedByBlacklist }, failed: 0, skippedDuplicates,
    // 兼容别名：前端/旧调用方仍在读这些字段，平滑过渡
    addedSources, updatedSources, addedSubscriptions: subItems.length, addedRules: ruleItems.length, addedTts: ttsItems.length, blockedByBlacklist }
}

/**
 * 契约第一节：把 collectAll 的各上游 results 聚合成一个 summary。
 * 兼容 core 改造前后两套字段（新 fetched/skipped/reasons，旧 added/total/skippedUrls），
 * added/updated 以 mergeCollected 的真入池数为准（契约决策1）。
 */
function summarizeCollect(results, merged) {
  const out = { fetched: 0, added: merged.added || 0, updated: merged.updated || 0, skipped: 0, failed: 0, skippedReasons: {}, failedReasons: {} }
  const bump = (obj, key, n) => { if (key && n) obj[key] = (obj[key] || 0) + n }
  for (const x of (results || [])) {
    if (!x || x.ok === false && !x.fetched && !x.added) { if (x && x.error) { out.failed += 1; bump(out.failedReasons, 'upstream', 1) } continue }
    const fetched = Number(x.fetched != null ? x.fetched : x.total != null ? x.total : x.added) || 0
    out.fetched += fetched
    // skipped：对象按 reasons 合并且加总；数字/字符串标记按契约不计条数（interval 等）
    const sk = x.skipped
    let reasonsFromSkippedObj = false
    if (sk && typeof sk === 'object') {
      reasonsFromSkippedObj = true
      for (const [k, v] of Object.entries(sk.reasons || sk)) { if (typeof v === 'number') { out.skipped += v; bump(out.skippedReasons, k, v) } }
    } else if (typeof sk === 'number') { out.skipped += sk }
    // core 形态：skipped 是数字，细分数在独立 skippedReasons 对象里（collector.js:378）
    if (!reasonsFromSkippedObj && x.skippedReasons && typeof x.skippedReasons === 'object') {
      for (const [k, v] of Object.entries(x.skippedReasons)) bump(out.skippedReasons, k, Number(v) || 0)
    }
    if (x.skippedUrls) { out.skipped += x.skippedUrls; bump(out.skippedReasons, 'unsupportedFormat', x.skippedUrls) }
    // failed：对象带 reason 则合并，数字直接加
    const fl = x.failed
    if (fl && typeof fl === 'object') {
      const n = Number(fl.count) || 1
      out.failed += n
      bump(out.failedReasons, fl.reason || 'parse', n)
    } else if (typeof fl === 'number') { out.failed += fl }
    // core 形态：failedReasons 独立对象（collector.js:379）
    if (x.failedReasons && typeof x.failedReasons === 'object') {
      for (const [k, v] of Object.entries(x.failedReasons)) bump(out.failedReasons, k, Number(v) || 0)
    }
    // 上游整体失败按 1 次 upstream
    if (x.ok === false && x.error) { out.failed += 1; bump(out.failedReasons, 'upstream', 1) }
  }
  // 合并 mergeCollected 的 skipped.reasons（duplicate/filtered 等）
  for (const [k, v] of Object.entries((merged && merged.skipped && typeof merged.skipped === 'object') ? merged.skipped : {})) {
    if (typeof v === 'number' && k !== 'reasons') { out.skipped += v; bump(out.skippedReasons, k, v) }
  }
  return out
}

// ---------- 发布前 diff 预览（契约批次5第二节）：只读，绝不落盘/不碰账本 ----------
// 与 dedupe.js:91 BENIGN_DIFF 同口径：仅这些字段不同视为噪声，不列进 changed.fields
const PREVIEW_BENIGN_DIFF = new Set(['header', 'cookie', 'userAgent', 'searchUrl', 'exploreUrl'])

/**
 * 算出"若现在发布"与"当前已发布"的差异。只读：
 * - export 传空 ledger{} + 空 dirty Set，allocateUpdateTime 只改这个临时对象，不读/写真实账本与文件
 * - 不写任何池、不调 publishAll、不进 write:all 锁
 */
function computePublishPreview(ctx) {
  const c = ctx || {}
  const S = c.store || store
  const P = c.publisher || publisher
  const D = c.dedupe || dedupe
  const fsMod = c.fs || fs
  // 四类主发布文件：kind 标签、池名、导出函数、对比 key、url/name 取值
  const specs = [
    { file: 'sources.json', kind: 'bookSource', pool: 'sources', exp: 'exportSources', key: s => s.bookSourceUrl, name: s => s.bookSourceName || s.name || '' },
    { file: 'rss.json', kind: 'rssSource', pool: 'subscriptions', exp: 'exportRss', key: s => s.sourceUrl || s.bookSourceUrl, name: s => s.sourceName || s.name || '' },
    { file: 'rules.json', kind: 'replaceRule', pool: 'rules', exp: 'exportRules', key: s => s.pattern || (s.name + '|' + s.pattern), name: s => s.name || '' },
    { file: 'tts.json', kind: 'tts', pool: 'tts', exp: 'exportTts', key: s => s.key || s.url, name: s => s.name || '' }
  ]
  const pubDir = c.pubDir || S.dataPath('publish')
  const added = [], removed = [], changed = []
  for (const sp of specs) {
    if (typeof P[sp.exp] !== 'function') return { ok: false, error: 'publisher 缺少 ' + sp.exp + '，无法预览' }
    // 目标态：空账本隔离，allocateUpdateTime 只改这个临时对象，不读/写真实账本与文件
    const target = P[sp.exp](S.loadPool(sp.pool), {}, new Set()) || []
    // 当前已发布态：读文件，缺失当作空
    let current = []
    const f = path.join(pubDir, sp.file)
    try { if (fsMod.existsSync(f)) current = S.readJson(f, []) || [] } catch (e) { current = [] }
    const curMap = new Map(), tgtMap = new Map()
    for (const o of current) { const k = sp.key(o); if (k) curMap.set(k, o) }
    for (const o of target) { const k = sp.key(o); if (k) tgtMap.set(k, o) }
    const item = (o, k) => ({ url: k, name: sp.name(o) || '', kind: sp.kind })
    for (const [k, o] of tgtMap) if (!curMap.has(k)) added.push(item(o, k))
    for (const [k, o] of curMap) if (!tgtMap.has(k)) removed.push(item(o, k))
    for (const [k, o] of tgtMap) {
      const prev = curMap.get(k)
      if (!prev) continue
      const fields = (typeof D.diffFields === 'function' ? D.diffFields(prev, o) : []).filter(x => !PREVIEW_BENIGN_DIFF.has(x))
      if (fields.length) changed.push(Object.assign(item(o, k), { fields }))
    }
  }
  const summary = { added: added.length, removed: removed.length, changed: changed.length, total: added.length + removed.length + changed.length }
  return { ok: true, preview: true, added, removed, changed, summary }
}

// ---------- 服务器 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const key = req.method + ' ' + url.pathname

  // 鉴权：管理台页面与所有管理 API 需 Basic Auth（浏览器弹原生框，登录后 fetch 自动带凭据）；
  // /publish/* 与 /api/health 公开，保证手机 Legado 订阅不受影响。
  if (!isPublicPath(url, req.method) && !checkBasicAuth(req)) {
    res.writeHead(401, {
      'Content-Type': 'application/json; charset=utf-8',
      'WWW-Authenticate': 'Basic realm="booksource-hub", charset="UTF-8"',
      'Cache-Control': 'no-store'
    })
    return res.end(JSON.stringify({ ok: false, error: '需要登录' }))
  }

  if (key === 'GET /api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' })
    res.write(': connected\n\n')
    log.addSse(res)
    return
  }

  const fn = routes[key]
  if (fn) {
    try {
      const out = await fn(req, url, res)
      if (res.headersSent) return // 路由已自行写响应（如整包导出的下载流）
      return send(res, 200, out)
    } catch (e) {
      log.pushLog({ module: 'API', level: 'error', msg: key + ' → ' + String(e.message).slice(0, 120) })
      return send(res, 500, { ok: false, error: String(e.message).slice(0, 200) })
    }
  }

  // 静态管理台：GET / 或 /web/* → src/web/ 下的文件（目录穿越防护 + MIME）
  if (req.method === 'GET' || req.method === 'HEAD') {
    let rel = null
    if (url.pathname === '/' || url.pathname === '/index.html') rel = 'index.html'
    else if (url.pathname.startsWith('/web/')) rel = url.pathname.slice('/web/'.length)
    if (rel !== null) {
      const file = path.join(WEB_DIR, rel)
      if (!file.startsWith(WEB_DIR)) return send(res, 403, { ok: false })
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const ext = path.extname(file).toLowerCase()
        const type = MIME[ext] || 'application/octet-stream'
        const buf = fs.readFileSync(file)
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' })
        return res.end(req.method === 'HEAD' ? undefined : buf)
      }
    }
  }

  // 动态标签订阅 /publish/tag/<encoded标签>.json（公开，供手机 Legado 订阅任意标签）
  // 时间戳取自已发布 sources.json，稳定不抖动。缓存只放 1 分钟：分类/黑名单/删除都会改变订阅结果，
  // 且这些写操作已在各自路由里主动 clear；短 TTL 作为兜底，避免用户改完分类长时间看到旧订阅。
  if (req.method === 'GET' && url.pathname.startsWith('/publish/tag/') && url.pathname.endsWith('.json')) {
    let tag = ''
    try { tag = decodeURIComponent(url.pathname.slice('/publish/tag/'.length, -'.json'.length)) } catch (e) { tag = '' }
    if (!tag || /[\\/]/.test(tag)) return send(res, 400, { ok: false, error: 'bad tag' })
    const now = Date.now()
    const cached = tagSubCache.get(tag)
    let data
    if (cached && now - cached.at < 60 * 1000) data = cached.data
    else {
      data = publisher.exportByTag(tag)
      tagSubCache.set(tag, { at: now, data })
    }
    recordPublishAccess('tag/' + tag + '.json')
    return send(res, 200, JSON.stringify(data), 'application/json; charset=utf-8')
  }
  // 自定义筛选订阅 /publish/filter.json?<参数>（公开，手机 Legado 按条件订阅）
  // 从已发布书源（默认 scope=published）按参数实时筛选，返回裸数组，格式同 sources.json。
  // 缓存 60 秒，key 用完整 query 组合；发布/分类变更会主动 clear（见 tagSubCache.clear 处）。
  if (req.method === 'GET' && url.pathname === '/publish/filter.json') {
    const key = url.searchParams.toString()
    const now = Date.now()
    const cached = filterSubCache.get(key)
    let data
    try {
      if (cached && now - cached.at < 60 * 1000) data = cached.data
      else {
        const params = {}
        for (const k of url.searchParams.keys()) params[k] = url.searchParams.get(k)
        data = publisher.exportByFilter(params)
        filterSubCache.set(key, { at: now, data })
      }
    } catch (e) {
      return send(res, 200, '[]', 'application/json; charset=utf-8') // 参数异常不影响订阅：返回空数组
    }
    recordPublishAccess('filter.json' + (key ? '?' + key : ''))
    return send(res, 200, JSON.stringify(data), 'application/json; charset=utf-8')
  }
  // 标签订阅列表（供前端订阅入口展示可订阅标签）
  if (req.method === 'GET' && url.pathname === '/api/publish/tags') {
    return send(res, 200, { ok: true, tags: publisher.listPublishedTags() })
  }

  // 静态发布产物 /publish/*（公开）：记录访问 + ETag/304（用 size+mtime 做弱校验，避免每次算全文 md5）
  if (req.method === 'GET' && url.pathname.startsWith('/publish/')) {
    const rel = url.pathname.slice('/publish/'.length)
    const file = path.join(store.dataPath('publish'), rel)
    if (!file.startsWith(store.dataPath('publish'))) return send(res, 403, { ok: false })
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      recordPublishAccess(rel)
      const st = fs.statSync(file)
      const etag = `"${st.size}-${st.mtimeMs}"`
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { 'ETag': etag, 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' })
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'ETag': etag, 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' })
      return res.end(fs.readFileSync(file))
    }
    return send(res, 404, { ok: false, error: 'not found' })
  }

  // 免登录导入落地页：GET /import?url=<encodeURIComponent(订阅URL)>。只接受 http(s)，HTML 转义防 XSS。
  if (req.method === 'GET' && url.pathname === '/import') {
    const raw = url.searchParams.get('url') || ''
    let valid = ''
    try {
      const u = new URL(raw)
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) valid = u.toString()
    } catch (e) { valid = '' }
    const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
    const safe = esc(valid)
    const scheme = valid ? 'yuedu://import?url=' + encodeURIComponent(valid) : ''
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>导入书源订阅</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;max-width:560px;margin:8vh auto;padding:0 20px;color:#222;line-height:1.6}a.btn{display:inline-block;margin-top:18px;padding:12px 22px;background:#3b7;font-size:16px;color:#fff;text-decoration:none;border-radius:8px}.url{word-break:break-all;background:#f5f5f5;padding:8px 10px;border-radius:6px;font-size:13px;color:#555}</style></head><body>
<h2>扫码成功</h2>${valid
  ? `<p>请在手机上点击下方按钮，用 <b>阅读（Legado）</b> 打开并导入本订阅。</p><div class="url">${safe}</div><a class="btn" href="${esc(scheme)}">用阅读导入</a><p style="color:#888;font-size:13px;margin-top:16px">若点击无反应：请先安装阅读 App，然后复制上方地址，在「阅读 → 我的 → 导入书源 → 网络导入」中粘贴。</p>`
  : `<p style="color:#c33">订阅地址无效或缺失。请从管理台重新生成导入链接。</p>`}
</body></html>`
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' })
    return res.end(html)
  }

  send(res, 404, { ok: false, error: 'no route: ' + key })
})

// 单测 require 本文件只取鉴权辅助函数，不监听端口 / 不启动调度
if (!process.env.BSH_NO_LISTEN) server.listen(PORT, '0.0.0.0', () => {
  log.pushLog({ module: '系统', level: 'info', msg: `booksource-hub 监听 0.0.0.0:${PORT}` })
  console.log(`[booksource-hub] listening on 0.0.0.0:${PORT}`)
  if (!(cfg.auth && cfg.auth.password)) {
    log.pushLog({ module: '安全', level: 'warn', msg: '未设置 ADMIN_PASSWORD / auth.password，管理台无鉴权（同网段任何人可改配置）。建议设置密码后重启。' })
    console.warn('[booksource-hub] WARNING: 未设置管理密码，管理台无鉴权暴露在 0.0.0.0')
  }

  // 定时调度（默认关闭；data/config.json 里 scheduler.enabled=true 打开）
  applyScheduler()
})

// 导出纯函数供离线单测（鉴权分支），不影响生产运行
module.exports = { safeEqual, checkBasicAuth, isPublicPath, routes, summarizeCollect, computePublishPreview, normalizeUpstreamUrl, findDuplicateUpstream, rssKey, mergeCollected, computeChangesSummary, proxyHealthStatus, computeHealthEvidence }
