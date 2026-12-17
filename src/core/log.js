'use strict'
/**
 * 结构化日志：内存环形缓冲 + SSE 推送 + jsonl 落盘（按天分片）。
 * 落盘写在 pushLog 最后、整段 try/catch：写失败自动停掉落盘，绝不影响内存环与 SSE 主流程。
 */
const fs = require('node:fs')
const store = require('./store')

const MAX_LOGS = 3000
const DEFAULT_MAX_AGE_DAYS = 7
const logs = []
const sseClients = new Set()

let diskEnabled = true
let diskOk = true
let curFd = null        // 只缓存 1 个 fd，不缓存日志内容（256m 内存下开销可忽略）
let curKey = ''         // 'day|logs目录'，变了就 close 旧的开新的
let warnedOnce = false

function dayKey(d) { return new Date(d || Date.now()).toISOString().slice(0, 10).replace(/-/g, '') }
function logFilePath(day) { return store.dataPath('logs', 'app-' + day + '.jsonl') }

function appendToDisk(row) {
  if (!diskEnabled || !diskOk) return
  try {
    const day = dayKey()
    const dir = store.dataPath('logs')
    const key = day + '|' + dir
    if (key !== curKey) {
      flushLogs()
      fs.mkdirSync(dir, { recursive: true })
      curFd = fs.openSync(logFilePath(day), 'a') // O_APPEND：单行追加
      curKey = key
    }
    fs.writeSync(curFd, JSON.stringify(row) + '\n') // msg 里的换行被 JSON 转义，单行安全
  } catch (e) {
    diskOk = false
    if (!warnedOnce) {
      warnedOnce = true
      try { console.error('[log] 落盘失败，已停止落盘：' + (e && e.message)) } catch (_) {}
    }
  }
}

function pushLog(entry) {
  const row = Object.assign({ at: Date.now() }, entry)
  logs.push(row)
  if (logs.length > MAX_LOGS) logs.shift()
  for (const res of sseClients) {
    try { res.write('data: ' + JSON.stringify(row) + '\n\n') } catch (e) { sseClients.delete(res) }
  }
  appendToDisk(row) // 最后一步：写盘失败也不影响上面的内存/SSE/返回值
  return row
}

function listLogs(n = 200, level = '') {
  let arr = logs
  if (level) arr = arr.filter(x => x.level === level)
  return arr.slice(-n)
}

function addSse(res) {
  sseClients.add(res)
  res.on('close', () => sseClients.delete(res))
}

/** 关闭当前 fd（切换天 / 优雅退出 / 测试切目录时调用） */
function flushLogs() {
  if (curFd != null) { try { fs.closeSync(curFd) } catch (_) {} curFd = null; curKey = '' }
}

/** 开关落盘（关时顺手 flush）；测试或运维可临时关闭 */
function setDiskEnabled(on) {
  diskEnabled = !!on
  if (!diskEnabled) flushLogs()
  else { diskOk = true; warnedOnce = false }
}

function diskStatus() {
  return { enabled: diskEnabled, ok: diskOk, file: logFilePath(dayKey()) }
}

/** 从磁盘读历史日志：由近及远扫 app-*.jsonl，逐行解析容错，按 level 过滤，凑够 n 条按时间正序返回 */
function readLogFiles(opts = {}) {
  const n = Math.max(1, Number(opts.n) || 200)
  const level = opts.level || ''
  const days = Math.max(1, Number(opts.days) || 1)
  const dir = store.dataPath('logs')
  let files = []
  try { files = fs.readdirSync(dir).filter(f => /^app-\d{8}\.jsonl$/.test(f)).sort().reverse() } catch (e) { return [] }
  // days=1 读当天；>1 按文件名日期过滤（文件名 YYYYMMDD = UTC 日期）
  if (days === 1) {
    const today = dayKey()
    files = files.filter(f => f === 'app-' + today + '.jsonl')
  } else {
    const cutoff = dayKey(new Date(Date.now() - (days - 1) * 86400000))
    files = files.filter(f => f.slice(4, 12) >= cutoff)
  }
  const out = []
  outer: for (const f of files) {
    let text = ''
    try { text = fs.readFileSync(store.dataPath('logs', f), 'utf8') } catch (e) { continue }
    const lines = text.split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim()
      if (!line) continue
      let row
      try { row = JSON.parse(line) } catch (e) { continue }
      if (level && row.level !== level) continue
      out.unshift(row)
      if (out.length >= n) break outer
    }
  }
  return out
}

/** 清理旧日志：dryRun 只报不删；正在写的当天文件跳过。返回 {removed, kept} */
function cleanupLogs(maxAgeDays = DEFAULT_MAX_AGE_DAYS, dryRun = false) {
  const dir = store.dataPath('logs')
  const report = { removed: [], kept: [] }
  if (!fs.existsSync(dir)) return report
  const cutoff = Date.now() - Math.max(1, Number(maxAgeDays) || DEFAULT_MAX_AGE_DAYS) * 86400000
  const todayFile = 'app-' + dayKey() + '.jsonl'
  for (const f of fs.readdirSync(dir).filter(f => /^app-\d{8}\.jsonl$/.test(f)).sort()) {
    if (f === todayFile) { report.kept.push(f); continue } // 别删正在写的文件
    let st
    try { st = fs.statSync(store.dataPath('logs', f)) } catch (e) { continue }
    if (st.mtimeMs < cutoff) {
      if (!dryRun) { try { fs.unlinkSync(store.dataPath('logs', f)) } catch (e) {} }
      report.removed.push(f)
    } else report.kept.push(f)
  }
  return report
}

module.exports = { pushLog, listLogs, addSse, logs, flushLogs, setDiskEnabled, diskStatus, readLogFiles, cleanupLogs }
