'use strict'
/** 负缓存：只缓存确定性判死，临时失败不缓存。落 data/discovery-negcache.json。 */
const store = require('../store')

function load() { return store.readJson(store.dataPath('discovery-negcache.json'), {}) }
function save(m) { store.atomicWriteJson(store.dataPath('discovery-negcache.json'), m) }

/** key 命中且在 TTL 内返回 true */
function isNegative(key, ttlDays) {
  const m = load()
  const e = m[key]
  if (!e) return false
  const ttl = (Number(ttlDays) || 7) * 24 * 3600 * 1000
  return (Date.now() - (e.at || 0)) < ttl
}

/** 标记确定性判死（reason 传 'temp' 类不写） */
function markNegative(key, reason) {
  if (/temp|timeout|rate|429|5\d\d|network/i.test(String(reason))) return
  const m = load()
  m[key] = { at: Date.now(), reason: String(reason).slice(0, 80) }
  save(m)
}

module.exports = { load, save, isNegative, markNegative }
