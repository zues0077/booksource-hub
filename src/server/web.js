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
const rssChecker = require('../core/rssChecker')
const ruleChecker = require('../core/ruleChecker')
const publisher = require('../core/publisher')
const scheduler = require('../core/scheduler')
const parser = require('../core/parser')
const { withLock } = require('../core/lock')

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

// ---------- 鉴权（Basic Auth；仅当配置了密码才启用；/publish/* 与 /api/health 永远公开） ----------
function safeEqual(a, b) {
  const ba = Buffer.from(String(a)), bb = Buffer.from(String(b))
  if (ba.length !== bb.length) return false
  try { return crypto.timingSafeEqual(ba, bb) } catch (e) { return false }
}
function checkBasicAuth(req) {
  const needed = !!(cfg.auth && cfg.auth.password)
  if (!needed) return true // 未设密码保持开放，避免升级后把自己锁在外面
  const h = (req.headers && req.headers.authorization) || ''
  if (!h.startsWith('Basic ')) return false
  let u = '', p = ''
  try { const s = Buffer.from(h.slice(6), 'base64').toString('utf-8'); const i = s.indexOf(':'); u = s.slice(0, i); p = s.slice(i + 1) } catch (e) { return false }
  return safeEqual(u, cfg.auth.user || 'admin') && safeEqual(p, cfg.auth.password)
}
/** 公开路径：手机订阅、健康检查、CORS 预检 */
function isPublicPath(url, method) {
  if (method === 'OPTIONS') return true
  if (url.pathname.startsWith('/publish/')) return true
  if (url.pathname === '/api/health') return true
  return false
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
    return withLock('write:all', async () => {
      store.backupPool('before-collect')
      const ups = loadUpstreams().filter(u => !body.upstreamId || u.id === body.upstreamId)
      const state = store.loadState()
      const r = await collector.collectAll(cfg.collect, ups, state)
      const merged = mergeCollected(r.items)
      state.lastCollect = Date.now()
      store.saveState(state)
      log.pushLog({ module: '采集', level: 'info', msg: `采集完成，新增书源 ${merged.addedSources}，更新 ${merged.updatedSources || 0}，订阅 ${merged.addedSubscriptions}，规则 ${merged.addedRules}` })
      return { ok: true, results: r.results, ...merged }
    })
  },

  'POST /api/check': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
      const all = store.loadPool('sources')
      // 只在选中的子集上测活，但回写必须落到完整池子（避免 limit 切片覆盖整池）
      let targets = all
      if (body.id) targets = targets.filter(s => s.bookSourceUrl === body.id)
      if (body.limit) targets = targets.slice(0, Number(body.limit))
      const kwPath = path.join(CONFIG_DIR, 'keywords.json')
      const kwConfig = fs.existsSync(kwPath) ? JSON.parse(fs.readFileSync(kwPath, 'utf-8')) : {}
      let checked = 0
      const summary = {}
      // force=强制重测（忽略当日已测与退避）
      const checkCfg = Object.assign({}, cfg.check, body.force ? { force: true } : {})
      if (body.ids && Array.isArray(body.ids)) {
        const idSet = new Set(body.ids)
        targets = targets.filter(s => idSet.has(s.bookSourceUrl))
      }
      await checker.checkAll(targets, checkCfg, kwConfig, (source, result, changed) => {
        checked++
        summary[result.status] = (summary[result.status] || 0) + 1
      })
      // targets 里的对象引用就是 all 里的同一批对象，checkAll 已原地改好，保存完整 all
      store.savePool('sources', all)
      return { ok: true, checked, summary }
    })
  },

  'POST /api/check/rss': async (req) => {
    const body = await readBody(req)
    return withLock('write:all', async () => {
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
    })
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
        const out = ruleChecker.checkRuleOne(r, sample)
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
    })
  },

  'POST /api/reload-config': async () => {
    cfg = loadConfig()
    applyScheduler()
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

  'GET /api/logs': async (req, url) => ({
    ok: true, items: log.listLogs(Number(url.searchParams.get('n') || 200), url.searchParams.get('level') || '')
  })
}

function loadUpstreams() {
  const f = path.join(CONFIG_DIR, 'upstreams.json')
  try { return JSON.parse(fs.readFileSync(f, 'utf-8')).upstreams || [] }
  catch (e) { return [] }
}

// ---------- 调度器（模块级，供配置热重建） ----------
let sch = null
const KW_PATH = path.join(CONFIG_DIR, 'keywords.json')

/** 构造定时任务集合；每个任务体都包进 write:all 锁，与手动 API 串行，避免并发覆盖池子 */
function buildSchedulerTasks() {
  return {
    collect: async () => withLock('write:all', async () => {
      store.backupPool('scheduled-collect')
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
    checkRss: async () => withLock('write:all', async () => {
      const pool = store.loadPool('subscriptions')
      for (const s of pool) {
        const r = await rssChecker.checkRssOne(s, cfg.check)
        s._meta = s._meta || {}
        const prev = s._meta.rssHealth || {}
        if (!prev.ruleHash || prev.ruleHash === r.ruleHash) s._meta.rssHealth = r
      }
      store.savePool('subscriptions', pool)
    }),
    publish: async () => withLock('write:all', async () => { publisher.publishAll() })
  }
}

function buildSchedulerIntervals() {
  return {
    collect: cfg.collect.intervalHours,
    check: cfg.check.intervalHours,
    checkRss: cfg.scheduler.checkRssIntervalHours,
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
  if (!sch) {
    sch = scheduler.createScheduler(store, cfg, { proxyHealthy: () => !!(net.getProxy && net.getProxy()) })
    sch.start(buildSchedulerTasks(), buildSchedulerIntervals())
    log.pushLog({ module: '调度', level: 'info', msg: '定时调度已启用' })
  } else {
    sch.reconfigure(buildSchedulerTasks(), buildSchedulerIntervals())
  }
}

/** 把采集结果按类型去重合并入三个池子（/api/collect 与定时采集共用） */
function mergeCollected(items) {
  const pool = store.loadPool('sources')
  let addedSources = 0, updatedSources = 0
  const subItems = [], ruleItems = [], sourceItems = []
  for (const it of items || []) {
    if (it._kind === 'rssSource') { subItems.push(it); continue }
    if (it._kind === 'replaceRule') { ruleItems.push(it); continue }
    sourceItems.push(it)
  }
  // 一次性批量去重：采集项之间先按 better 合并，再按 URL 与现有池比较。
  // 关键：池里已有同 URL 的项只做"原位替换"，绝不 push，否则产生同 URL 两条、统计虚高。
  if (sourceItems.length) {
    const byUrl = new Map()
    for (let i = 0; i < pool.length; i++) if (pool[i].bookSourceUrl) byUrl.set(pool[i].bookSourceUrl, i)
    const pending = new Map()
    for (const it of sourceItems) {
      const key = it.bookSourceUrl
      if (!key) continue
      const prev = pending.get(key)
      pending.set(key, prev ? dedupe.better(prev, it) : it)
    }
    for (const [url, item] of pending) {
      const idx = byUrl.get(url)
      if (idx === undefined) {
        pool.push(item)
        byUrl.set(url, pool.length - 1)
        addedSources++
      } else if (dedupe.better(pool[idx], item) === item) {
        // 采到的更好 → 原位替换；继承旧测活状态（内容指纹变了会被版本保护自动重测）
        const oldMeta = pool[idx]._meta
        if (oldMeta && oldMeta.health && item._meta && !item._meta.health) item._meta.health = oldMeta.health
        pool[idx] = item
        updatedSources++
      }
      // 池里的更好 → 保留原样，什么都不做
    }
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
  return { addedSources, updatedSources, addedSubscriptions: subItems.length, addedRules: ruleItems.length }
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
  if (!(cfg.auth && cfg.auth.password)) {
    log.pushLog({ module: '安全', level: 'warn', msg: '未设置 ADMIN_PASSWORD / auth.password，管理台无鉴权（同网段任何人可改配置）。建议设置密码后重启。' })
    console.warn('[booksource-hub] WARNING: 未设置管理密码，管理台无鉴权暴露在 0.0.0.0')
  }

  // 定时调度（默认关闭；data/config.json 里 scheduler.enabled=true 打开）
  applyScheduler()
})
