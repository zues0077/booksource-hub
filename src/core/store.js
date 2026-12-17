'use strict'
/**
 * 书源池持久化：JSON 分片 + 原子写 + 备份，零原生依赖。
 * 数据目录结构见实施方案 §2.2。
 */

const fs = require('node:fs')
const path = require('node:path')

let DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', '..', 'data')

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

/** 备份池子（写操作前调用） */
function backupPool(tag = 'manual') {
  ensureDirs()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (const kind of ['sources', 'subscriptions', 'rules']) {
    const src = dataPath('pool', kind + '.json')
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, dataPath('pool', kind + '.bak-' + stamp + '-' + tag + '.json'))
    }
  }
}

/** 追加健康证据 jsonl（断点续跑依据） */
function appendHealthEvidence(result) {
  ensureDirs()
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const file = dataPath('health', 'health-' + day + '.jsonl')
  fs.appendFileSync(file, JSON.stringify(result) + '\n', 'utf-8')
}

/** 读取今日已测 id（断点续跑） */
function loadedTodayIds() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const file = dataPath('health', 'health-' + day + '.jsonl')
  if (!fs.existsSync(file)) return new Set()
  const ids = new Set()
  for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
    if (!line.trim()) continue
    try { ids.add(JSON.parse(line).id) } catch (e) {}
  }
  return ids
}

module.exports = {
  setDataDir, dataPath, ensureDirs, atomicWriteJson, readJson,
  loadPool, savePool, loadState, saveState, backupPool,
  appendHealthEvidence, loadedTodayIds
}
