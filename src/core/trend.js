'use strict'
/**
 * 健康趋势聚合（批次2）：读 data/health/health-*.jsonl，按天聚合新增/失效、状态分布、域名耐用度排行。
 * 零 npm 依赖；读不到/解析失败的文件跳过，永不抛异常，读不到返回空结构。
 */
const fs = require('node:fs')
const store = require('./store')

const DEAD_STATUSES = new Set(['dead', 'invalid', 'blocked'])
function hostOf(id) {
  try { return new URL(String(id || '')).hostname.toLowerCase() } catch (e) { return '' }
}

/** 从一行 jsonl 取事件字段，坏行返回 null */
function parseRow(line) {
  if (!line || !line.trim()) return null
  try {
    const r = JSON.parse(line)
    if (!r || typeof r !== 'object') return null
    return r
  } catch (e) { return null }
}

/**
 * 聚合健康趋势。
 * @param {number} days 回溯天数（按文件名日期 YYYYMMDD 过滤）
 * @returns {{daily:Array<{date:string,added:number,lost:number,byStatus:Object}>, summary:{total:number,byStatus:Object,topDomains:Array}}}
 */
function getTrend(days = 7) {
  const empty = { daily: [], summary: { total: 0, byStatus: {}, topDomains: [] } }
  try {
    const dir = store.dataPath('health')
    if (!fs.existsSync(dir)) return empty
    const n = Math.max(1, Number(days) || 7)
    const cutoff = new Date(Date.now() - (n - 1) * 86400000).toISOString().slice(0, 10).replace(/-/g, '')
    let files = fs.readdirSync(dir).filter(f => /^health-\d{8}\.jsonl$/.test(f)).sort()
    files = files.filter(f => f.slice(7, 15) >= cutoff)
    if (!files.length) return empty

    const seenIds = new Set() // 全局首次出现 = 新增
    const dayMap = new Map() // date -> {added,lost,byStatus}
    const globalStatus = {} // 状态分布（每个 id 取最新一次）
    const domainStat = new Map() // host -> {seen, ok, dead} 耐用度

    for (const f of files) {
      const date = f.slice(7, 15)
      let d = dayMap.get(date)
      if (!d) { d = { added: 0, lost: 0, byStatus: {} }; dayMap.set(date, d) }
      let text = ''
      try { text = fs.readFileSync(store.dataPath('health', f), 'utf8') } catch (e) { continue }
      for (const line of text.split(/\r?\n/)) {
        const r = parseRow(line)
        if (!r) continue
        const id = String(r.id || r.url || '')
        const status = String(r.status || 'unknown')
        // 当日状态分布
        d.byStatus[status] = (d.byStatus[status] || 0) + 1
        // 新增：全局首次出现的 id
        if (id && !seenIds.has(id)) { seenIds.add(id); d.added++ }
        // 失效：当天判定为死态（按行计，代表当日观测到的失效事件）
        if (DEAD_STATUSES.has(status)) d.lost++
        // 全局最新状态（后读的文件/行覆盖）
        if (id) globalStatus[id] = status
        // 域名耐用度
        const host = hostOf(id)
        if (host) {
          const st = domainStat.get(host) || { seen: 0, ok: 0, dead: 0 }
          st.seen++
          if (status === 'ok' || status === 'weak') st.ok++
          if (DEAD_STATUSES.has(status)) st.dead++
          domainStat.set(host, st)
        }
      }
    }

    const daily = Array.from(dayMap.entries()).map(([date, v]) => ({ date, added: v.added, lost: v.lost, byStatus: v.byStatus }))
    const byStatus = {}
    for (const st of Object.values(globalStatus)) byStatus[st] = (byStatus[st] || 0) + 1
    const topDomains = Array.from(domainStat.entries())
      .map(([domain, v]) => ({ domain, seen: v.seen, ok: v.ok, dead: v.dead, durability: v.seen ? Number((v.ok / v.seen).toFixed(3)) : 0 }))
      .sort((a, b) => b.durability - a.durability || b.seen - a.seen)
      .slice(0, 20)
    return { daily, summary: { total: Object.keys(globalStatus).length, byStatus, topDomains } }
  } catch (e) {
    return empty
  }
}

module.exports = { getTrend }
