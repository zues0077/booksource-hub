'use strict'
/**
 * 有效分类：读 _meta.manual（人工纠错值）覆盖自动分类值。
 * 展示 / 筛选 / 发布 / 订阅统一走这里，保证人工分类在全链路一致生效。
 * facets（分面分类）从 _meta.facets 读取；若无则按现有字段惰性推断，保证旧数据也有分面。
 */

const facets = require('./facets')

/** 取一条源的有效分类；manual 里出现的字段覆盖自动值 */
function effectiveCategory(source) {
  const s = source || {}
  const rawAutoAud = (s._meta && s._meta.audience) || 'general'
  const auto = {
    mediaType: (s._meta && s._meta.mediaType) || 'text',
    tags: (s._meta && s._meta.tags) ? s._meta.tags.slice() : [],
    audience: (rawAutoAud === 'liubei' || rawAutoAud === 'adult') ? 'adult' : (rawAutoAud === 'female' ? 'general' : rawAutoAud)
  }
  const manual = (s._meta && s._meta.manual) || null
  if (!manual) {
    auto.facets = sourceFacets(s)
    auto.grade = auto.facets.grade || 'general'
    auto.female = !!auto.facets.female
    auto.genre = (auto.facets.genre || []).slice()
    auto.verifyKind = facets.verifyKind(s)
    auto.unverified = facets.isUnverified(s)
    auto.discoveryOnly = facets.isDiscoveryOnly(s)
    return auto
  }
  const out = Object.assign({}, auto)
  // 新语义：audience 对外收敛为 general/adult（兼容 liubei→adult）
  const rawAud = out.audience
  out.audience = (rawAud === 'liubei' || rawAud === 'adult') ? 'adult' : (rawAud === 'female' ? 'general' : rawAud)
  if (manual.mediaType) out.mediaType = manual.mediaType
  if (Array.isArray(manual.tags)) out.tags = manual.tags.slice()
  else if (typeof manual.tags === 'string') out.tags = manual.tags.split(/[,，、\s]+/).filter(Boolean)
  if (manual.audience) {
    const ma = manual.audience
    out.audience = (ma === 'liubei' || ma === 'adult') ? 'adult' : (ma === 'female' ? 'general' : ma)
  }
  out.manual = true
  out.facets = sourceFacets(s)
  // 内容分类三字段从 facets 投射到顶层，方便发布/筛选统一读取
  out.grade = out.facets.grade || 'general'
  out.female = !!out.facets.female
  out.genre = (out.facets.genre || []).slice()
  out.verifyKind = facets.verifyKind(s)
  out.unverified = facets.isUnverified(s)
  out.discoveryOnly = facets.isDiscoveryOnly(s)
  return out
}

/** 取分面：优先用已落库的 _meta.facets，否则惰性推断（不写回，保持只读） */
function sourceFacets(source) {
  const f = source && source._meta && source._meta.facets
  return f || facets.inferFacets(source)
}

/**
 * 合并采集更新：把旧源的 _meta.manual 继承到新源（重采不冲掉人工分类）。
 * 就地修改 newSource，返回它。
 */
function inheritManual(newSource, oldSource) {
  const m = oldSource && oldSource._meta && oldSource._meta.manual
  if (m) {
    newSource._meta = newSource._meta || {}
    newSource._meta.manual = JSON.parse(JSON.stringify(m))
  }
  return newSource
}

/** 规范化 manual 输入为可存储结构（去空、类型收敛） */
function normalizeManual(input) {
  const m = input || {}
  const out = {}
  const VALID_MEDIA = ['text', 'audio', 'comic', 'video', 'file']
  const VALID_AUD = ['general', 'female', 'adult', 'liubei']
  if (VALID_MEDIA.includes(m.mediaType)) out.mediaType = m.mediaType
  if (m.audience && VALID_AUD.includes(m.audience)) out.audience = m.audience
  if (Array.isArray(m.tags)) out.tags = m.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 20)
  else if (typeof m.tags === 'string') out.tags = m.tags.split(/[,，、\s]+/).map(t => t.trim()).filter(Boolean).slice(0, 20)
  // 人工分面覆盖（受控取值，避免自由字符串污染正交面）
  if (m.facets && typeof m.facets === 'object') {
    const ff = m.facets
    const f = {}
    const VF = facets.VALID_KINDS, VA = facets.VALID_AUDS, VAc = facets.VALID_ACCESS,
      VS = facets.VALID_SURFACE, VP = facets.VALID_PURPOSE, VApp = facets.VALID_APP
    const pick = (v, valid) => Array.isArray(v) ? v.map(x => String(x).trim()).filter(x => valid.includes(x)).slice(0, 8) : []
    if (VF.includes(ff.contentKind)) f.contentKind = ff.contentKind
    if (VA.includes(ff.audience)) f.audience = ff.audience
    if (VApp.includes(ff.appFamily)) f.appFamily = ff.appFamily
    if (facets.VALID_GRADE.includes(ff.grade)) f.grade = ff.grade
    if (typeof ff.female === 'boolean') f.female = ff.female
    const gen = pick(ff.genre, facets.VALID_GENRE); if (gen.length) f.genre = gen
    const acc = pick(ff.access, VAc); if (acc.length) f.access = acc
    const sur = pick(ff.surface, VS); if (sur.length) f.surface = sur
    const pur = pick(ff.purpose, VP); if (pur.length) f.purpose = pur
    if (Object.keys(f).length) out.facets = f
  }
  return out
}

/**
 * 从 /api/pool/category 的 body 中拆出真实 manual 与 clear 意图。
 * 兼容三种历史调用形状：顶层直传、body.manual、body.manual.manual（双重包裹）。
 * 返回 { clear:boolean, manual:object }，manual 为最内层对象。
 */
function unwrapManual(body) {
  const b = body || {}
  let m = b.manual || b
  while (m && m.manual && typeof m.manual === 'object' && !Array.isArray(m.manual)) {
    m = m.manual
  }
  const clear = !!b.clear || !!(m && m.clear)
  return { clear, manual: m }
}

module.exports = { effectiveCategory, inheritManual, normalizeManual, unwrapManual }
