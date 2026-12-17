'use strict'
/** 结构化日志：内存环形缓冲 + SSE 推送（重启即丢；文件落盘尚未实现） */

const MAX_LOGS = 3000
const logs = []
const sseClients = new Set()

function pushLog(entry) {
  const row = Object.assign({ at: Date.now() }, entry)
  logs.push(row)
  if (logs.length > MAX_LOGS) logs.shift()
  for (const res of sseClients) {
    try { res.write('data: ' + JSON.stringify(row) + '\n\n') } catch (e) { sseClients.delete(res) }
  }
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

module.exports = { pushLog, listLogs, addSse, logs }
