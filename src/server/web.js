'use strict'
/**
 * booksource-hub Web/Docker 外壳（P0~P2 + 三类检测）。
 * 纯 Node http，零 npm 依赖。core 业务模块挂到 REST 路由，日志用 SSE。
 */

const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const store = require('../core/store')
const net = require('../core/net')
const log = require('../core/log')
const collector = require('../core/collector')
const dedupe = require('../core/dedupe')
const checker = require('../core/checker')
const rssChecker = require('../core/rssChecker')
const ruleChecker = require('../core/ruleChecker')
const publisher = require('../core/publisher')
const scheduler = require('../core/scheduler')
const parser = require('../core/parser')

const PORT = Number(process.env.PORT || 8736)
const PUBLIC_PORT = Number(process.env.PUBLIC_PORT || 0)
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')
const CONFIG_DIR = path.join(__dirname, '..', '..', 'config')
const WEB_DIR = path.join(__dirname, '..', 'web')
const MAX_BODY = 16 * 1024 * 1024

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
    const byStatus = {}
    const byMedia = {}
    const byAudience = {}
    const byTag = {}
    for (const s of sources) {
      const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
      byStatus[st] = (byStatus[st] || 0) + 1
      const cls = parser.classifySource(s)
      byMedia[cls.mediaType] = (byMedia[cls.mediaType] || 0) + 1
      byAudience[cls.audience] = (byAudience[cls.audience] || 0) + 1
      for (const t of cls.tags) byTag[t] = (byTag[t] || 0) + 1
    }
    return { ok: true, sources: sources.length, subscriptions: subs.length, rules: rules.length, byStatus, byMedia, byAudience, byTag }
  },

  'GET /api/pool': async (req, url) => {
    const kind = url.searchParams.get('kind') || 'sources'
    const q = (url.searchParams.get('q') || '').toLowerCase()
    const type = (url.searchParams.get('type') || '').toLowerCase()      // mediaType: text/audio/comic/video/file
    const tag = (url.searchParams.get('tag') || '').toLowerCase()
    const audience = (url.searchParams.get('audience') || '').toLowerCase() // adult/female/general
    const status = (url.searchParams.get('status') || '').toLowerCase()
    let arr = store.loadPool(kind)
    if (q) arr = arr.filter(s => (s.bookSourceName || s.sourceName || '').toLowerCase().includes(q) || (s.bookSourceUrl || s.sourceUrl || '').toLowerCase().includes(q))
    if (kind === 'sources' && (type || tag || audience || status)) {
      arr = arr.filter(s => {
        const cls = parser.classifySource(s)
        const st = (s._meta && s._meta.health && s._meta.health.status) || 'pending'
        if (type && cls.mediaType !== type) return false
        if (audience && cls.audience !== audience) return false
        if (tag && !cls.tags.some(t => t.toLowerCase() === tag)) return false
        if (status && st !== status) return false
        return true
      })
    }
    const limit = Math.min(500, Number(url.searchParams.get('limit') || 100))
    const offset = Number(url.searchParams.get('offset') || 0)
    return { ok: true, total: arr.length, items: arr.slice(offset, offset + limit) }
  },

  'POST /api/collect': async (req) => {
    const body = await readBody(req)
    store.backupPool('before-collect')
    const ups = loadUpstreams().filter(u => !body.upstreamId || u.id === body.upstreamId)
    const state = store.loadState()
    const r = await collector.collectAll(cfg.collect, ups, state)
    const merged = mergeCollected(r.items)
    state.lastCollect = Date.now()
    store.saveState(state)
    log.pushLog({ module: '采集', level: 'info', msg: `采集完成，新增书源 ${merged.addedSources}，订阅 ${merged.addedSubscriptions}，规则 ${merged.addedRules}` })
    return { ok: true, results: r.results, ...merged }
  },

  'POST /api/check': async (req) => {
    const body = await readBody(req)
    const all = store.loadPool('sources')
    // 只在选中的子集上测活，但回写必须落到完整池子（避免 limit 切片覆盖整池）
    let targets = all
    if (body.id) targets = targets.filter(s => s.bookSourceUrl === body.id)
    if (body.limit) targets = targets.slice(0, Number(body.limit))
    const kwPath = path.join(CONFIG_DIR, 'keywords.json')
    const kwConfig = fs.existsSync(kwPath) ? JSON.parse(fs.readFileSync(kwPath, 'utf-8')) : {}
    let checked = 0
    const summary = {}
    await checker.checkAll(targets, cfg.check, kwConfig, (source, result, changed) => {
      checked++
      summary[result.status] = (summary[result.status] || 0) + 1
    })
    // targets 里的对象引用就是 all 里的同一批对象，checkAll 已原地改好，保存完整 all
    store.savePool('sources', all)
    return { ok: true, checked, summary }
  },

  'POST /api/check/rss': async (req) => {
    const body = await readBody(req)
    const all = store.loadPool('subscriptions')
    let targets = all
    if (body.id) targets = targets.filter(s => s.sourceUrl === body.id)
    if (body.limit) targets = targets.slice(0, Number(body.limit))
    let checked = 0
    const summary = {}
    for (const s of targets) {
      const r = await rssChecker.checkRssOne(s, cfg.check)
      checked++
      summary[r.status] = (summary[r.status] || 0) + 1
      s._meta = s._meta || {}
      // 防旧结果覆盖：ruleHash/sortUrlHash 一致才写
      const prev = s._meta.rssHealth || {}
      if (!prev.ruleHash || prev.ruleHash === r.ruleHash) s._meta.rssHealth = r
      if (cfg.check.jitterMs) await new Promise(res => setTimeout(res, Math.floor(Math.random() * cfg.check.jitterMs)))
    }
    store.savePool('subscriptions', all)
    return { ok: true, checked, summary }
  },

  'POST /api/check/rules': async (req) => {
    const body = await readBody(req)
    const all = store.loadPool('rules')
    let targets = all
    if (body.limit) targets = targets.slice(0, Number(body.limit))
    // 样本可从请求体传（bookName/origin/title/content），无样本则仅语法校验
    const sample = body.sample || null
    let checked = 0
    const summary = {}
    for (const r of targets) {
      const out = ruleChecker.checkRuleOne(r, sample)
      checked++
      summary[out.status] = (summary[out.status] || 0) + 1
      r._meta = r._meta || {}
      r._meta.ruleHealth = out
    }
    store.savePool('rules', all)
    return { ok: true, checked, summary }
  },

  'POST /api/publish': async (req) => {
    const manifest = publisher.publishAll()
    // 用请求 Host 动态生成订阅 URL：手机用哪个 IP/域名访问，就返回对应的地址
    const rawHost = (req && req.headers && req.headers.host) || `127.0.0.1:${PORT}`
    const host = rawHost.includes(':') && !rawHost.startsWith('[') ? rawHost : `${rawHost}:${PORT}`
    const base = `http://${host}/publish`
    return { ok: true, manifest, urls: {
      sources: `${base}/sources.json`,
      rss: `${base}/rss.json`,
      rules: `${base}/rules.json`,
      manifest: `${base}/manifest.json`
    } }
  },

  'POST /api/reload-config': async () => {
    cfg = loadConfig()
    return { ok: true, msg: '配置已重载', port: cfg.server.port }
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
    const patch = body && body.config ? body.config : body
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: '配置格式错误' }
    const userFile = store.dataPath('config.json')
    const user = fs.existsSync(userFile) ? JSON.parse(fs.readFileSync(userFile, 'utf-8')) : {}
    const merged = deepMerge(user, patch)
    store.atomicWriteJson(userFile, merged)
    cfg = loadConfig()
    log.pushLog({ module: '设置', level: 'info', msg: '配置已保存并重载' })
    return { ok: true, msg: '配置已保存并重载' }
  },

  'GET /api/logs': async (req, url) => ({
    ok: true, items: log.listLogs(Number(url.searchParams.get('n') || 200), url.searchParams.get('level') || '')
  })
}

function loadUpstreams() {
  const f = path.join(CONFIG_DIR, 'upstreams.json')
  try { return JSON.parse(fs.readFileSync(f, 'utf-8')).upstreams || [] }
  catch (e) { return [] }
}

/** 把采集结果按类型去重合并入三个池子（/api/collect 与定时采集共用） */
function mergeCollected(items) {
  const pool = store.loadPool('sources')
  let addedSources = 0
  const subItems = [], ruleItems = []
  for (const it of items || []) {
    if (it._kind === 'rssSource') { subItems.push(it); continue }
    if (it._kind === 'replaceRule') { ruleItems.push(it); continue }
    const d = dedupe.dedupeSources([it], pool)
    if (d.kept.length) { pool.push(d.kept[0]); addedSources++ }
  }
  store.savePool('sources', pool)
  if (subItems.length) {
    const cur = store.loadPool('subscriptions')
    const seen = new Set(cur.map(x => x.sourceUrl))
    for (const s of subItems) if (!seen.has(s.sourceUrl)) { cur.push(s); seen.add(s.sourceUrl) }
    store.savePool('subscriptions', cur)
  }
  if (ruleItems.length) {
    const cur = store.loadPool('rules')
    const seen = new Set(cur.map(x => x.name + '|' + x.pattern))
    for (const r of ruleItems) { const k = r.name + '|' + r.pattern; if (!seen.has(k)) { cur.push(r); seen.add(k) } }
    store.savePool('rules', cur)
  }
  return { addedSources, addedSubscriptions: subItems.length, addedRules: ruleItems.length }
}

// ---------- 服务器 ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const key = req.method + ' ' + url.pathname

  if (key === 'GET /api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' })
    res.write(': connected\n\n')
    log.addSse(res)
    return
  }

  const fn = routes[key]
  if (fn) {
    try {
      const out = await fn(req, url)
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

  // 静态发布产物 /publish/*
  if (req.method === 'GET' && url.pathname.startsWith('/publish/')) {
    const rel = url.pathname.slice('/publish/'.length)
    const file = path.join(store.dataPath('publish'), rel)
    if (!file.startsWith(store.dataPath('publish'))) return send(res, 403, { ok: false })
    if (fs.existsSync(file) && fs.statSync(file).isFile()) {
      return send(res, 200, fs.readFileSync(file), 'application/json; charset=utf-8')
    }
    return send(res, 404, { ok: false, error: 'not found' })
  }

  send(res, 404, { ok: false, error: 'no route: ' + key })
})

server.listen(PORT, '0.0.0.0', () => {
  log.pushLog({ module: '系统', level: 'info', msg: `booksource-hub 监听 0.0.0.0:${PORT}` })
  console.log(`[booksource-hub] listening on 0.0.0.0:${PORT}`)

  // 定时调度（默认关闭；data/config.json 里 scheduler.enabled=true 打开）
  if (cfg.scheduler && cfg.scheduler.enabled) {
    const sch = scheduler.createScheduler(store, cfg)
    const kwPath = path.join(CONFIG_DIR, 'keywords.json')
    sch.start({
      collect: async () => {
        store.backupPool('scheduled-collect')
        const state = store.loadState()
        const r = await collector.collectAll(cfg.collect, loadUpstreams(), state)
        mergeCollected(r.items)
        state.lastCollect = Date.now()
        store.saveState(state)
      },
      check: async () => {
        const kw = fs.existsSync(kwPath) ? JSON.parse(fs.readFileSync(kwPath, 'utf-8')) : {}
        const pool = store.loadPool('sources')
        await checker.checkAll(pool, cfg.check, kw)
        store.savePool('sources', pool)
      },
      checkRss: async () => {
        const pool = store.loadPool('subscriptions')
        for (const s of pool) {
          const r = await rssChecker.checkRssOne(s, cfg.check)
          s._meta = s._meta || {}
          const prev = s._meta.rssHealth || {}
          if (!prev.ruleHash || prev.ruleHash === r.ruleHash) s._meta.rssHealth = r
        }
        store.savePool('subscriptions', pool)
      },
      publish: async () => { publisher.publishAll() }
    }, {
      collect: cfg.collect.intervalHours,
      check: cfg.check.intervalHours,
      checkRss: cfg.scheduler.checkRssIntervalHours,
      publish: cfg.scheduler.publishIntervalHours
    })
    log.pushLog({ module: '系统', level: 'info', msg: '定时调度已启用' })
  }
})
