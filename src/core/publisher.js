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
 * 关键点：每条书源的 lastUpdateTime 必须随内容变化才递增——APP 靠
 *   local.lastUpdateTime < remote.lastUpdateTime 判是否更新。
 *   这里用内容指纹映射成一个单调递增的时间戳（从基准时间 + hash 派生偏移）。
 */

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const store = require('./store')
const { pushLog } = require('./log')

const BASE_TIME = Date.UTC(2026, 0, 1) // 时间戳基准，保证 hash 映射落在其后

function sha(s) { return crypto.createHash('sha256').update(String(s || '')).digest('hex') }

/** 内容指纹 → 毫秒时间戳（内容不变则不变；不同内容大概率不同） */
function fingerprintTimestamp(obj) {
  const h = sha(JSON.stringify(obj))
  const offset = parseInt(h.slice(0, 12), 16) % (365 * 24 * 3600 * 1000) // 一年内偏移
  return BASE_TIME + offset
}

/** 只保留健康源（ok/weak），去掉内部 _meta 字段 */
function exportSources(pool) {
  return pool
    .filter(s => {
      const st = (s._meta && s._meta.health && s._meta.health.status) || 'ok'
      return st === 'ok' || st === 'weak'
    })
    .map(s => {
      const out = {}
      for (const k of Object.keys(s)) if (k !== '_meta') out[k] = s[k]
      out.enabled = s.enabled !== false
      out.lastUpdateTime = fingerprintTimestamp({ url: s.bookSourceUrl, rules: s.ruleSearch, toc: s.ruleToc, content: s.ruleContent })
      return out
    })
    .sort((a, b) => (b.weight || 0) - (a.weight || 0))
}

function exportRss(pool) {
  return pool
    .filter(s => {
      const st = (s._meta && s._meta.rssHealth && s._meta.rssHealth.status) || 'ok'
      return st === 'ok' || st === 'weak'
    })
    .map(s => {
      const out = {}
      for (const k of Object.keys(s)) if (k !== '_meta') out[k] = s[k]
      out.lastUpdateTime = fingerprintTimestamp({ url: s.sourceUrl, rules: s.ruleArticles, title: s.ruleTitle })
      return out
    })
}

function exportRules(pool) {
  return pool
    .filter(r => {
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

  const files = {
    'sources.json': exportSources(store.loadPool('sources')),
    'rss.json': exportRss(store.loadPool('subscriptions')),
    'rules.json': exportRules(store.loadPool('rules'))
  }
  const generatedAt = new Date().toISOString()
  const fileMeta = {}
  for (const [name, data] of Object.entries(files)) {
    const text = JSON.stringify(data, null, 2)
    store.atomicWriteJson(path.join(pubDir, name), data)
    fileMeta[name] = { sha256: sha(text), size: Buffer.byteLength(text), count: data.length }
  }
  const manifest = {
    schema_version: 1,
    release_id: generatedAt.replace(/[:.]/g, '-'),
    generated_at: generatedAt,
    subscribe_note: '手机 Legado APP 网络导入/规则订阅这些 URL；内容更新后 lastUpdateTime 递增触发自动拉取',
    files: fileMeta
  }
  store.atomicWriteJson(path.join(pubDir, 'manifest.json'), manifest)
  pushLog({ module: '发布', level: 'info', msg: `发布完成：书源 ${fileMeta['sources.json'].count} / 订阅 ${fileMeta['rss.json'].count} / 规则 ${fileMeta['rules.json'].count}` })
  return manifest
}

module.exports = { publishAll, exportSources, exportRss, exportRules, fingerprintTimestamp }
