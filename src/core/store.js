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

/**
 * 备份池子（写操作前调用），写后按轮转策略清理：保留最近 keep 份 + 每天最后一份。
 * @param keep 每个 kind 保留的最近份数，默认 5
 */
function backupPool(tag = 'manual', keep = 5) {
  ensureDirs()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  for (const kind of ['sources', 'subscriptions', 'rules']) {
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
  const files = fs.readdirSync(poolDir).filter(f => /^(sources|subscriptions|rules)\.bak-/.test(f)).sort()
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

/** 手动清理备份/原始快照，dryRun 预览 */
function cleanupData(opts = {}) {
  const report = { backups: { removed: [], kept: [] }, raw: [] }
  if (opts.backups !== false) report.backups = rotateBackups(opts.keepBackups || 5, !!opts.dryRun)
  return report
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
  loadPool, savePool, loadState, saveState, backupPool, rotateBackups, cleanupData,
  appendHealthEvidence, loadedTodayIds
}
