'use strict'
/**
 * 书源池持久化：JSON 分片 + 原子写 + 备份，零原生依赖。
 * 数据目录结构见实施方案 §2.2。
 */

const fs = require('node:fs')
const path = require('node:path')

let DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')

// 健康证据批量落盘（仿 web.js publishAccess）：内存缓冲 + 定时/定量刷盘，避免每条 open/write/close。
const HEALTH_BATCH_MAX = 50
const HEALTH_FLUSH_MS = 5000
let healthBuf = []
let healthBufDay = ''
let healthTimer = null

function setDataDir(dir) { DATA_DIR = dir }
function dataPath(...parts) { return path.join(DATA_DIR, ...parts) }

function ensureDirs() {
  for (const d of ['pool', 'raw', 'health', 'publish', 'logs']) {
    fs.mkdirSync(dataPath(d), { recursive: true })
  }
}

/** 原子写：先写 .tmp 再 rename，防断电损坏 */
function atomicWriteJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf-8')
  fs.renameSync(tmp, file)
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')) }
  catch (e) { return fallback }
}

function loadPool(kind = 'sources') {
  return readJson(dataPath('pool', kind + '.json'), [])
}

function savePool(kind, arr) {
  atomicWriteJson(dataPath('pool', kind + '.json'), arr)
}

function loadState() {
  return readJson(dataPath('state.json'), { cursors: {}, lastRun: {}, pushHistory: [] })
}

function saveState(state) {
  atomicWriteJson(dataPath('state.json'), state)
}

/**
 * 备份池子（写操作前调用），写后按轮转策略清理：保留最近 keep 份 + 每天最后一份。
 * @param keep 每个 kind 保留的最近份数，默认 5
 */
function backupPool(tag = 'manual', keep = 5) {
  ensureDirs()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (const kind of ['sources', 'subscriptions', 'rules', 'tts']) {
    const src = dataPath('pool', kind + '.json')
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dataPath('pool', kind + '.bak-' + stamp + '-' + tag + '.json'))
    }
  }
  return rotateBackups(keep, false)
}

/**
 * 备份轮转：每个 kind 只留最近 keep 份 + 每天最后一份，其余删除。
 * stamp 形如 2026-12-17T07-43-40-875Z，前 10 位即日期，字典序=时间序。
 * @returns {removed:[], kept:[]}（dryRun=true 时只统计不删）
 */
function rotateBackups(keep = 5, dryRun = false) {
  const poolDir = dataPath('pool')
  if (!fs.existsSync(poolDir)) return { removed: [], kept: [] }
  const keepN = Math.max(1, Number(keep) || 5)
  const report = { removed: [], kept: [] }
  const files = fs.readdirSync(poolDir).filter(f => /^(sources|subscriptions|rules|tts)\.bak-/.test(f)).sort()
  const byKind = {}
  for (const f of files) {
    const kind = f.split('.bak-')[0]
    ;(byKind[kind] = byKind[kind] || []).push(f)
  }
  for (const [kind, list] of Object.entries(byKind)) {
    const keepSet = new Set()
    // 1) 每天最后一份（按日期分组，取最后一个）
    const byDay = {}
    for (const f of list) {
      const day = (f.split('.bak-')[1] || '').slice(0, 10)
      byDay[day] = f // 已排序，最后覆盖即当天最后一份
    }
    for (const f of Object.values(byDay)) keepSet.add(f)
    // 2) 最近 keepN 份
    for (const f of list.slice(-keepN)) keepSet.add(f)
    for (const f of list) {
      if (keepSet.has(f)) { report.kept.push(f); continue }
      if (!dryRun) { try { fs.unlinkSync(path.join(poolDir, f)) } catch (e) {} }
      report.removed.push(f)
    }
  }
  return report
}

/**
 * 清理 raw 原始快照：删除超过 maxAgeDays 的旧快照，但每个上游目录保留最新一份。
 * @returns {removed:[], kept:number}
 */
function cleanupRaw(maxAgeDays = 30, dryRun = false) {
  const rawDir = dataPath('raw')
  const report = { removed: [], kept: 0 }
  if (!fs.existsSync(rawDir)) return report
  const cutoff = Date.now() - (Math.max(1, Number(maxAgeDays) || 30)) * 24 * 3600 * 1000
  for (const name of fs.readdirSync(rawDir)) {
    const dir = path.join(rawDir, name)
    let stat
    try { stat = fs.statSync(dir) } catch (e) { continue }
    if (!stat.isDirectory()) continue
    const files = fs.readdirSync(dir).filter(f => /^snapshot-.*\.json$/.test(f)).sort()
    for (let i = 0; i < files.length; i++) {
      const fp = path.join(dir, files[i])
      let st
      try { st = fs.statSync(fp) } catch (e) { continue }
      // 最新一份始终保留；其余超过 cutoff 的删除
      const isLatest = i === files.length - 1
      if (!isLatest && st.mtimeMs < cutoff) {
        if (!dryRun) { try { fs.unlinkSync(fp) } catch (e) {} }
        report.removed.push(path.join('raw', name, files[i]))
      } else report.kept++
    }
  }
  return report
}

/**
 * 纯函数：按文件名日期轮转 health-YYYYMMDD.jsonl（不按 mtime，按数据日期）。
 * @returns {removed:[], kept:number}
 */
function pruneHealthFiles(dir, maxAgeDays = 45, now = Date.now(), dryRun = false) {
  const report = { removed: [], kept: 0 }
  if (!dir || !fs.existsSync(dir)) return report
  const days = Math.max(1, Number(maxAgeDays) || 45)
  const cutoff = new Date(Number(now) - days * 24 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '')
  for (const name of fs.readdirSync(dir)) {
    const m = name.match(/^health-(\d{8})\.jsonl$/)
    if (!m) continue
    if (m[1] < cutoff) {
      if (!dryRun) { try { fs.unlinkSync(path.join(dir, name)) } catch (e) {} }
      report.removed.push(path.join('health', name))
    } else report.kept++
  }
  return report
}

/** 手动清理备份/原始快照/健康证据，dryRun 预览 */
function cleanupData(opts = {}) {
  const report = { backups: { removed: [], kept: [] }, raw: { removed: [], kept: 0 }, health: { removed: [], kept: 0 } }
  if (opts.backups !== false) report.backups = rotateBackups(opts.keepBackups || 5, !!opts.dryRun)
  if (opts.raw !== false) report.raw = cleanupRaw(opts.rawMaxAgeDays || 30, !!opts.dryRun)
  if (opts.health !== false) report.health = pruneHealthFiles(dataPath('health'), opts.healthMaxAgeDays || 45, Date.now(), !!opts.dryRun)
  return report
}

/** 追加健康证据 jsonl（断点续跑依据）：攒缓冲，定量/定时/退出时批量落盘 */
function appendHealthEvidence(result) {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  // 跨天：先把旧日的缓冲落盘，再切到新日
  if (healthBufDay && healthBufDay !== day) flushHealthEvidence()
  healthBufDay = day
  healthBuf.push(result)
  if (healthBuf.length >= HEALTH_BATCH_MAX) flushHealthEvidence()
  else if (!healthTimer) {
    healthTimer = setInterval(flushHealthEvidence, HEALTH_FLUSH_MS)
    if (healthTimer.unref) healthTimer.unref() // 记忆铁律：不 unref 会拖住进程退出
  }
}

/** 把缓冲里的健康证据一次性写入当日 jsonl；写失败保留缓冲下次重试，绝不吞掉丢数据 */
function flushHealthEvidence() {
  if (!healthBuf.length) return 0
  const day = healthBufDay || new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const batch = healthBuf
  const text = batch.map(r => JSON.stringify(r)).join('\n') + '\n'
  try {
    ensureDirs()
    fs.appendFileSync(dataPath('health', 'health-' + day + '.jsonl'), text, 'utf-8')
  } catch (e) {
    return 0 // 写失败：保留 healthBuf/healthBufDay，下次 flush 重试（不 clearInterval）
  }
  // 写成功才清空，且只清除已写入的这批（期间若有新 push 进来，保留）
  healthBuf = healthBuf.slice(batch.length)
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null }
  return batch.length
}

/** 读取今日已测 id（断点续跑）：磁盘今日文件 + 内存未 flush 的同日缓冲，返回并集 */
function loadedTodayIds() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const file = dataPath('health', 'health-' + day + '.jsonl')
  const ids = new Set()
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue
      try { ids.add(JSON.parse(line).id) } catch (e) {}
    }
  }
  // 合并内存缓冲（同日未落盘的 id），避免批量写期间断点续跑漏判
  if (healthBufDay === day) {
    for (const r of healthBuf) { if (r && r.id != null) ids.add(r.id) }
  }
  return ids
}

/**
 * 列出 pool 目录下的备份文件（*.bak-*.json），按时间倒序。
 * @returns {Array<{kind,stamp,tag,file,size,mtime}>}
 */
function listBackups() {
  const poolDir = dataPath('pool')
  if (!fs.existsSync(poolDir)) return []
  const out = []
  for (const f of fs.readdirSync(poolDir)) {
    // 形如 sources.bak-2026-12-17T07-43-40-875Z-manual.json
    // stamp 是固定 ISO 变体（含连字符），tag 可能也含连字符（如 before-restore），故按 stamp 精确切分
    const m = f.match(/^([a-z]+)\.bak-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)-(.+)\.json$/)
    if (!m) continue
    try {
      const st = fs.statSync(path.join(poolDir, f))
      out.push({ kind: m[1], stamp: m[2], tag: m[3], file: f, size: st.size, mtime: st.mtimeMs })
    } catch (e) {}
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/**
 * 从备份恢复对应 kind 的池。安全铁律：恢复前先 backupPool('before-restore')；
 * file 必须在 pool 目录内且匹配 .bak- 格式（防路径穿越）；atomicWrite 覆盖。
 * @returns {{ok:boolean, kind?:string, restored?:number, error?:string}}
 */
function restoreBackup(file) {
  try {
    const name = String(file || '')
    // 只接受纯文件名（无路径分隔符/..），且匹配 kind.bak-*.json
    if (!name || name !== path.basename(name) || /[\\/]/.test(name) || name.includes('..')) {
      return { ok: false, error: '非法备份文件名' }
    }
    const m = name.match(/^([a-z]+)\.bak-(.+)\.json$/)
    if (!m) return { ok: false, error: '备份文件名格式不符' }
    const kind = m[1]
    if (!['sources', 'subscriptions', 'rules', 'tts'].includes(kind)) return { ok: false, error: '未知池类型' }
    const src = dataPath('pool', name)
    if (!fs.existsSync(src)) return { ok: false, error: '备份文件不存在' }
    const data = readJson(src, null)
    if (!Array.isArray(data)) return { ok: false, error: '备份内容不是数组' }
    // 恢复前先备份现状，防误操作可回滚
    backupPool('before-restore')
    savePool(kind, data)
    return { ok: true, kind, restored: data.length }
  } catch (e) { return { ok: false, error: String(e && e.message || e) } }
}

module.exports = {
  setDataDir, dataPath, ensureDirs, atomicWriteJson, readJson,
  loadPool, savePool, loadState, saveState, backupPool, rotateBackups, cleanupRaw, cleanupData,
  appendHealthEvidence, flushHealthEvidence, loadedTodayIds, listBackups, restoreBackup, pruneHealthFiles
}

// 进程退出前把残留缓冲落盘（放 store.js 模块级、全进程唯一，避免 web.js 重复注册）。
// 'exit' 覆盖正常退出；SIGTERM/SIGINT 默认会跳过 exit 事件，故显式 flush 后再退出。
process.on('exit', flushHealthEvidence)
for (const sig of ['SIGTERM', 'SIGINT']) {
  try { process.on(sig, () => { flushHealthEvidence(); process.exit(0) }) } catch (e) {}
}
