'use strict'
/**
 * 池子单条管理：四类对象（书源/订阅/规则/TTS引擎）通用的定位、标注、软删除、恢复、新增、编辑。
 * 主键：sources→bookSourceUrl，subscriptions→sourceUrl，rules→pattern，tts→key(name|url)。
 * 全部通过 store.loadPool/savePool 整池读写，由 web 层 withLock('write:all') 串行保护。
 */

const store = require('./store')
const parser = require('./parser')
const governance = require('./governance')

const KEYS = { sources: 'bookSourceUrl', subscriptions: 'sourceUrl', rules: 'pattern', tts: 'key' }
const KINDS = Object.keys(KEYS)

function keyOf(kind) { return KEYS[kind] }
function idOf(kind, item) { return item && item[keyOf(kind)] }

function load(kind) { return store.loadPool(kind) }
function save(kind, arr) { store.savePool(kind, arr) }

function findIndex(kind, id) {
  const key = keyOf(kind)
  return load(kind).findIndex(x => String(x[key]) === String(id))
}

/** 标注（治理字段 + 顶层 enabled 同步）。index 可选：指定则按数组下标定位（同 URL 多条时精确） */
function mark(kind, id, patch, index) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  const arr = load(kind)
  const idx = Number.isInteger(index) && index >= 0 && index < arr.length
    ? index
    : arr.findIndex(x => String(x[keyOf(kind)]) === String(id))
  if (idx < 0) return { ok: false, error: '未找到：' + id }
  // disabled 是治理真相源：写入 _meta.manual.disabled，同时同步顶层启用字段兼容旧逻辑。
  // 书源/订阅顶层是 enabled，规则的顶层是 isEnabled，两者都要同步，避免语义打架。
  if (typeof patch.disabled === 'boolean') {
    if (kind === 'rules') arr[idx].isEnabled = !patch.disabled
    else arr[idx].enabled = !patch.disabled
    // 保留 disabled 交给 applyGovernance 写入 manual（不再删除）
  }
  arr[idx]._meta = arr[idx]._meta || {}
  governance.applyGovernance(arr[idx], patch)
  save(kind, arr)
  return { ok: true, item: arr[idx] }
}

/** 清除治理标注（不改分类字段） */
function unmark(kind, id, fields) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  const arr = load(kind)
  const key = keyOf(kind)
  const idx = arr.findIndex(x => String(x[key]) === String(id))
  if (idx < 0) return { ok: false, error: '未找到：' + id }
  governance.clearGovernance(arr[idx], fields)
  if (Array.isArray(fields) && fields.includes('disabled')) {
    if (kind === 'rules') arr[idx].isEnabled = true
    else arr[idx].enabled = true
  }
  save(kind, arr)
  return { ok: true, item: arr[idx] }
}

/** 软删除：移入 data/pool/trash.json 留档 */
function softDelete(kind, id) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  const arr = load(kind)
  const key = keyOf(kind)
  const idx = arr.findIndex(x => String(x[key]) === String(id))
  if (idx < 0) return { ok: false, error: '未找到：' + id }
  return softDeleteIdx(kind, arr, idx)
}

/** 按数组下标软删除（同 URL 多条时精确定位到具体一条；调用方需按 index 倒序删避免漂移） */
function softDeleteAt(kind, index) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  const arr = load(kind)
  if (!Number.isInteger(index) || index < 0 || index >= arr.length) return { ok: false, error: '下标越界：' + index }
  return softDeleteIdx(kind, arr, index)
}

function softDeleteIdx(kind, arr, idx) {
  const item = arr[idx]
  const key = keyOf(kind)
  const id = String(idOf(kind, item))
  const trash = store.readJson(store.dataPath('pool', 'trash.json'), [])
  // 保证 deletedAt 严格递增：一次删多条时同毫秒不冲突（restore 按 deletedAt 定位）
  let deletedAt = Date.now()
  const last = trash[trash.length - 1]
  if (last && deletedAt <= Number(last.deletedAt || 0)) deletedAt = Number(last.deletedAt) + 1
  trash.push({ kind, id, item, deletedAt })
  store.atomicWriteJson(store.dataPath('pool', 'trash.json'), trash)
  arr.splice(idx, 1)
  save(kind, arr)
  return { ok: true, deleted: { kind, id }, trashCount: trash.length }
}

/** 从回收站恢复 */
function restore(trashId) {
  const trash = store.readJson(store.dataPath('pool', 'trash.json'), [])
  const idx = trash.findIndex(t => String(t.deletedAt) === String(trashId))
  if (idx < 0) return { ok: false, error: '回收站条目不存在：' + trashId }
  const rec = trash[idx]
  if (!KINDS.includes(rec.kind)) return { ok: false, error: '未知类型：' + rec.kind }
  const arr = load(rec.kind)
  const key = keyOf(rec.kind)
  const id = idOf(rec.kind, rec.item)
  if (arr.some(x => String(x[key]) === String(id))) {
    // 已存在同名条目，避免重复
    trash.splice(idx, 1); store.atomicWriteJson(store.dataPath('pool', 'trash.json'), trash)
    return { ok: true, restored: false, reason: '池中已存在，未重复恢复' }
  }
  arr.push(rec.item)
  save(rec.kind, arr)
  trash.splice(idx, 1)
  store.atomicWriteJson(store.dataPath('pool', 'trash.json'), trash)
  return { ok: true, restored: true, item: rec.item }
}

function listTrash() {
  const trash = store.readJson(store.dataPath('pool', 'trash.json'), [])
  return trash.map(t => ({ trashId: t.deletedAt, kind: t.kind, id: t.id, name: t.item.bookSourceName || t.item.sourceName || t.item.name || t.id, deletedAt: t.deletedAt })).reverse()
}

/** 手工新增（走 parser 归一；已存在则拒绝） */
function add(kind, raw) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  let item
  if (kind === 'sources') item = parser.normalizeBookSource(raw, 'manual')
  else if (kind === 'subscriptions') item = parser.normalizeRssSource(raw, 'manual')
  else if (kind === 'tts') item = parser.normalizeTts(raw, 'manual')
  else item = parser.normalizeReplaceRule(raw)
  if (!item) return { ok: false, error: '数据不合法或缺少必填字段' }
  const arr = load(kind)
  const key = keyOf(kind)
  const id = idOf(kind, item)
  if (arr.some(x => String(x[key]) === String(id))) return { ok: false, error: '已存在：' + id }
  if (kind === 'rules' && !item._meta) item._meta = { source: 'manual', fetchedAt: Date.now() }
  item._meta = item._meta || {}
  item._meta.origin = 'manual'
  arr.push(item)
  save(kind, arr)
  return { ok: true, item }
}

/** 编辑单条字段（白名单：不允许改主键和 _meta） */
function edit(kind, id, fields) {
  if (!KINDS.includes(kind)) return { ok: false, error: '未知类型：' + kind }
  const arr = load(kind)
  const key = keyOf(kind)
  const idx = arr.findIndex(x => String(x[key]) === String(id))
  if (idx < 0) return { ok: false, error: '未找到：' + id }
  const editable = {}
  for (const [k, v] of Object.entries(fields || {})) {
    if (k === key || k === '_meta') continue
    editable[k] = v
  }
  Object.assign(arr[idx], editable)
  save(kind, arr)
  return { ok: true, item: arr[idx] }
}

module.exports = { KINDS, keyOf, load, save, mark, unmark, softDelete, softDeleteAt, restore, listTrash, add, edit }
