'use strict'
/**
 * 黑名单：按域名 / URL 模式拦截采集入库。
 * 存 data/blacklist.json：{ domains:[], patterns:[] }。
 * domains 精确匹配 host（自动去 www）；patterns 支持 glob（*）与 /正则/ 形式。
 */

const store = require('./store')

function load() {
  const d = store.readJson(store.dataPath('blacklist.json'), {})
  return { domains: Array.isArray(d.domains) ? d.domains : [], patterns: Array.isArray(d.patterns) ? d.patterns : [] }
}
function save(d) { store.atomicWriteJson(store.dataPath('blacklist.json'), { domains: d.domains, patterns: d.patterns }) }

function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '') } catch (e) { return '' }
}

function globToRe(g) {
  const esc = String(g).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
  try { return new RegExp('^' + esc + '$', 'i') } catch (e) { return null }
}

/** 判断一个 URL 是否命中黑名单，返回命中的规则或 null */
function match(url) {
  const d = load()
  const host = hostOf(url)
  for (const h of d.domains) {
    if (host && host === String(h).toLowerCase().replace(/^www\./, '')) return { type: 'domain', value: h }
  }
  for (const p of d.patterns) {
    const s = String(p)
    if (s.startsWith('/') && s.endsWith('/')) {
      try { if (new RegExp(s.slice(1, -1), 'i').test(String(url))) return { type: 'regex', value: p } } catch (e) {}
    } else {
      const re = globToRe(s)
      if (re && re.test(String(url))) return { type: 'glob', value: p }
    }
  }
  return null
}

function isBlacklisted(url) { return !!match(url) }

function add(kind, value) {
  const d = load()
  const v = String(value || '').trim()
  if (!v) return { ok: false, error: '值为空' }
  const list = kind === 'domain' ? d.domains : d.patterns
  const norm = kind === 'domain' ? v.toLowerCase().replace(/^www\./, '') : v
  if (!list.includes(norm)) list.push(norm)
  save(d)
  return { ok: true, kind, value: norm }
}

function remove(kind, value) {
  const d = load()
  const list = kind === 'domain' ? d.domains : d.patterns
  const norm = String(value || '').trim().toLowerCase().replace(/^www\./, '')
  const i = list.findIndex(x => String(x).toLowerCase().replace(/^www\./, '') === norm)
  if (i >= 0) list.splice(i, 1)
  save(d)
  return { ok: true, removed: i >= 0 }
}

module.exports = { load, save, match, isBlacklisted, add, remove, hostOf }
