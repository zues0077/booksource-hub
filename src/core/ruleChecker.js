'use strict'
/**
 * ReplaceRule 替换规则检测（纯本地，无联网测活）。
 * 按 readori/legado 官方执行语义：
 *   1) pattern 非空；isRegex 时用 new RegExp 编译（近似 Java Pattern），拒尾部未转义 |（防超时）
 *   2) scope/excludeScope 用 contains(name)||contains(origin) 语义（不是 CSS selector）
 *   3) scopeTitle/scopeContent 至少一个为真，否则永不生效
 *   4) 样本回放：标题/正文应用规则，结果须非空，记录是否产生变化
 * 状态：ok（编译+命中样本+非空变化）/ weak（编译过但样本未触发）/ invalid（语法错/作用域矛盾/替换后空）/ uncheckable（无样本或依赖外部变量）。
 */

/** 检测尾部未转义的 |（Java Pattern.compile 前的防护，防替换超时） */
function hasTrailingUnescapedPipe(pattern) {
  const s = String(pattern || '').replace(/\s+$/, '')
  if (!s.endsWith('|')) return false
  // 数末尾前面的反斜杠个数，奇数表示被转义
  let bs = 0
  for (let i = s.length - 2; i >= 0 && s[i] === '\\'; i--) bs++
  return bs % 2 === 0
}

/** 静态校验：能否编译、作用域是否有效 */
function validateRule(r) {
  const errors = []
  const pattern = String(r.pattern == null ? '' : r.pattern)
  if (!pattern) errors.push('pattern 为空')
  const isRegex = r.isRegex !== false
  let regex = null
  if (isRegex && pattern) {
    if (hasTrailingUnescapedPipe(pattern)) errors.push('尾部未转义的 |（替换超时风险）')
    try { regex = new RegExp(pattern, 'g') } catch (e) { errors.push('正则编译失败: ' + String(e.message).slice(0, 60)) }
  }
  if (!r.scopeTitle && !r.scopeContent) errors.push('scopeTitle 与 scopeContent 均为 false（规则永不生效）')
  return { ok: errors.length === 0, errors, regex, isRegex, pattern }
}

/** scope 命中判定：contains(name)||contains(origin)，excludeScope 命中则排除 */
function scopeMatches(r, sample) {
  const scope = String(r.scope || '')
  const exclude = String(r.excludeScope || '')
  const name = String(sample.bookName || '')
  const origin = String(sample.origin || '')
  const containsAny = (expr, n, o) => {
    if (!expr) return false
    return expr.split(/[,，;；]/).map(s => s.trim()).filter(Boolean).some(x => n.includes(x) || o.includes(x))
  }
  if (scope && !containsAny(scope, name, origin)) return false
  if (exclude && containsAny(exclude, name, origin)) return false
  return true
}

/** 应用单条替换到一段文本 */
function applyReplace(r, text, regex) {
  const replacement = String(r.replacement == null ? '' : r.replacement)
  if (r.isRegex === false) return String(text).split(r.pattern).join(replacement)
  if (!regex) return String(text)
  // 每次调用重置 lastIndex（g 标志）
  regex.lastIndex = 0
  return String(text).replace(regex, replacement)
}

/**
 * 检测单条替换规则
 * @param {object} r ReplaceRule
 * @param {object} sample {bookName, origin, title, content} 样本（可选）
 */
function checkRuleOne(r, sample) {
  const v = validateRule(r)
  const base = { id: r.name || v.pattern, name: r.name || '' }
  if (!v.ok) return Object.assign(base, { status: 'invalid', detail: v.errors.join('；') })
  // 无样本 → 只能验证语法
  if (!sample || (!sample.title && !sample.content)) {
    return Object.assign(base, { status: 'uncheckable', detail: '无样本，仅语法校验通过' })
  }
  if (!scopeMatches(r, sample)) {
    return Object.assign(base, { status: 'weak', detail: '编译通过，样本未命中 scope' })
  }
  let changed = false
  let resultEmpty = false
  if (r.scopeTitle && sample.title != null) {
    const after = applyReplace(r, sample.title, v.regex)
    if (after !== sample.title) changed = true
    if (!after.trim()) resultEmpty = true
  }
  if (r.scopeContent && sample.content != null) {
    const after = applyReplace(r, sample.content, v.regex)
    if (after !== sample.content) changed = true
    if (!after.trim() && sample.content.trim()) resultEmpty = true
  }
  if (resultEmpty) return Object.assign(base, { status: 'invalid', detail: '替换后内容为空' })
  if (!changed) return Object.assign(base, { status: 'weak', detail: '样本命中但未产生替换（pattern 未匹配）' })
  return Object.assign(base, { status: 'ok', detail: '编译+作用域+样本替换均通过', evidence: { changed: true } })
}

/** 批量：无样本时只做静态校验 */
function checkRules(rules, samples) {
  return rules.map((r, i) => checkRuleOne(r, samples && samples[i]))
}

module.exports = { checkRuleOne, checkRules, validateRule, scopeMatches, applyReplace, hasTrailingUnescapedPipe }
