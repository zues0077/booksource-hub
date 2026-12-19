'use strict'
/**
 * 治理标注：与分类共用 _meta.manual 对象（分类字段由 category.js 管，本模块管治理字段）。
 * 治理字段：disabled 停用 / blacklisted 拉黑 / quality 优质 / note 备注 / approved 已放行 / resolved 去重已裁决
 *            / suspectedVariant 去重灰区标记（仅标记不删除，保留两条供比对）。
 * 全部是人工数据，重采时由 category.inheritManual 整块继承，永不被采集冲掉。
 *
 * 注意：条目顶层 enabled 是原始字段（parser 写入）；治理的 disabled 是人工覆盖，
 * 二者语义不同——发布时任一表示停用都要排除。
 */

const VALID_QUALITY = ['quality', 'normal', 'low']

/** 取一条源的治理标注（带默认值） */
function governance(source) {
  const m = (source && source._meta && source._meta.manual) || {}
  return {
    disabled: !!m.disabled,
    blacklisted: !!m.blacklisted,
    quality: VALID_QUALITY.includes(m.quality) ? m.quality : 'normal',
    note: typeof m.note === 'string' ? m.note : '',
    approved: !!m.approved,
    resolved: !!m.resolved,
    suspectedVariant: m.suspectedVariant && typeof m.suspectedVariant === 'object'
      ? m.suspectedVariant : null,
    // legado 端报错回传（用户贴来的失效清单/校验结果）：{ at, source, reason, raw, status, recheckAt }
    // 只标注 + 触发重测，不自动停用/拉黑（避免误伤）；发布侧按「标注且复测仍 ok/weak」剔除
    legadoError: m.legadoError && typeof m.legadoError === 'object' ? m.legadoError : null,
    // legado-server hub-check 站点层失败 + hub 自身仍 ok/weak：只记低权重可疑标注，不剔除发布
    legadoSuspect: m.legadoSuspect && typeof m.legadoSuspect === 'object' ? m.legadoSuspect : null,
    markedAt: m.markedAt || 0
  }
}

/** 判断是否应被发布排除（停用/拉黑/顶层 enabled:false） */
function isExcludedFromPublish(source) {
  if (!source) return true
  if (source.enabled === false) return true
  if (source.isEnabled === false) return true // 规则的顶层启用字段
  const m = (source._meta && source._meta.manual) || {}
  return !!(m.disabled || m.blacklisted)
}

/** 规范化治理输入，只保留合法字段；返回可合并进 _meta.manual 的补丁 */
function normalizeGovernance(input) {
  const b = input || {}
  const out = {}
  if (typeof b.disabled === 'boolean') out.disabled = b.disabled
  if (typeof b.blacklisted === 'boolean') out.blacklisted = b.blacklisted
  if (b.quality != null) out.quality = VALID_QUALITY.includes(b.quality) ? b.quality : 'normal'
  if (typeof b.note === 'string') out.note = String(b.note).slice(0, 500)
  if (typeof b.approved === 'boolean') out.approved = b.approved
  if (typeof b.resolved === 'boolean') out.resolved = b.resolved
  // 去重灰区：{ peer, reason, at }；peer 为对端 URL，reason 为差异原因
  if (b.suspectedVariant && typeof b.suspectedVariant === 'object') {
    const sv = b.suspectedVariant
    out.suspectedVariant = {
      peer: String(sv.peer || ''),
      reason: String(sv.reason || '').slice(0, 200),
      at: Number(sv.at) || Date.now()
    }
  }
  // legado 报错回传：{ at, source, reason, raw, status, recheckAt }
  // raw 为原始证据文本（如 getBookSources 里的 group/comment），reason 为归类短原因
  if (b.legadoError && typeof b.legadoError === 'object') {
    const le = b.legadoError
    out.legadoError = {
      at: Number(le.at) || Date.now(),
      source: String(le.source || 'legado').slice(0, 20),
      reason: String(le.reason || '').slice(0, 120),
      raw: String(le.raw || '').slice(0, 300),
      status: String(le.status || '').slice(0, 20),
      recheckAt: Number(le.recheckAt) || 0
    }
  }
  // legado hub-check 低权重可疑标注：{ at, source, category, reason, raw }
  // 只在「legado 站点层失败(强信号) 但 hub 自身仍 ok/weak」时写；不进发布剔除
  if (b.legadoSuspect && typeof b.legadoSuspect === 'object') {
    const ls = b.legadoSuspect
    out.legadoSuspect = {
      at: Number(ls.at) || Date.now(),
      source: String(ls.source || 'legado-check').slice(0, 20),
      category: String(ls.category || '').slice(0, 20),
      reason: String(ls.reason || '').slice(0, 120),
      raw: String(ls.raw || '').slice(0, 300)
    }
  }
  if (Object.keys(out).length) out.markedAt = Date.now()
  return out
}

/** 把治理补丁合并进一条源的 _meta.manual（就地修改，保留分类字段） */
function applyGovernance(source, patch) {
  source._meta = source._meta || {}
  source._meta.manual = source._meta.manual || {}
  Object.assign(source._meta.manual, normalizeGovernance(patch))
  return source
}

/** 清除指定治理字段（不改分类字段） */
function clearGovernance(source, fields) {
  const m = source && source._meta && source._meta.manual
  if (!m) return source
  const list = Array.isArray(fields) ? fields : [fields]
  for (const f of list) delete m[f]
  if (Object.keys(m).length === 0) delete source._meta.manual
  return source
}

module.exports = { governance, isExcludedFromPublish, normalizeGovernance, applyGovernance, clearGovernance, VALID_QUALITY }
