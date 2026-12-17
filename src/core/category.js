'use strict'
/**
 * 有效分类：读 _meta.manual（人工纠错值）覆盖自动分类值。
 * 展示 / 筛选 / 发布 / 订阅统一走这里，保证人工分类在全链路一致生效。
 */

/** 取一条源的有效分类；manual 里出现的字段覆盖自动值 */
function effectiveCategory(source) {
  const s = source || {}
  const auto = {
    mediaType: (s._meta && s._meta.mediaType) || 'text',
    tags: (s._meta && s._meta.tags) ? s._meta.tags.slice() : [],
    audience: (s._meta && s._meta.audience) || 'general'
  }
  const manual = (s._meta && s._meta.manual) || null
  if (!manual) return auto
  const out = Object.assign({}, auto)
  if (manual.mediaType) out.mediaType = manual.mediaType
  if (Array.isArray(manual.tags)) out.tags = manual.tags.slice()
  else if (typeof manual.tags === 'string') out.tags = manual.tags.split(/[,，、\s]+/).filter(Boolean)
  if (manual.audience) out.audience = manual.audience
  out.manual = true
  return out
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
  return out
}

module.exports = { effectiveCategory, inheritManual, normalizeManual }
