'use strict'
/**
 * 去重：L1 主键 bookSourceUrl → L2 域名变体+规则指纹 → L3 同内容变体。
 * 保留策略（抄 Co1dN1ght）：enabled > 注释全 > 分组多 > lastUpdateTime 新。
 */

function normalizeHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^www\./, '') }
  catch (e) { return '' }
}

/** 计算「注释完整度」分：分组里#注释越多越高（Co1dN1ght 口径的近似） */
function annotationScore(src) {
  const group = String(src.bookSourceGroup || '')
  return (group.match(/#/g) || []).length
}

/** 比较新旧，返回更该保留的一方 */
function better(a, b) {
  if (!a) return b
  if (!b) return a
  // 1) 启用优先
  if (a.enabled !== b.enabled) return a.enabled ? a : b
  // 2) 注释完整
  const aa = annotationScore(a), ba = annotationScore(b)
  if (aa !== ba) return aa > ba ? a : b
  // 3) 分组多
  const ag = String(a.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  const bg = String(b.bookSourceGroup || '').split(/[,，]/).filter(Boolean).length
  if (ag !== bg) return ag > bg ? a : b
  // 4) 更新时间新
  if ((a.lastUpdateTime || 0) !== (b.lastUpdateTime || 0)) return (a.lastUpdateTime || 0) > (b.lastUpdateTime || 0) ? a : b
  return a
}

/**
 * 去重主入口
 * @param {Array} list 待入库书源（已 normalize）
 * @param {Array} existing 现有池
 * @returns {{kept:Array, duplicates:Array}}
 */
function dedupeSources(list, existing = []) {
  const byUrl = new Map()
  for (const s of existing) byUrl.set(s.bookSourceUrl, s)
  const duplicates = []
  const keptMap = new Map()

  for (const s of list) {
    const key = s.bookSourceUrl
    // L1 主键
    if (keptMap.has(key)) {
      const keep = better(keptMap.get(key), s)
      duplicates.push({ id: key, reason: 'same-url', keptId: keep.bookSourceUrl })
      keptMap.set(key, keep)
      continue
    }
    // 与现有池同 url
    const prev = byUrl.get(key)
    if (prev) {
      const keep = better(prev, s)
      duplicates.push({ id: key, reason: 'same-url-existing', keptId: keep.bookSourceUrl })
      keptMap.set(key, keep)
      continue
    }
    keptMap.set(key, s)
  }
  return { kept: Array.from(keptMap.values()), duplicates }
}

/**
 * 域名变体检测（报告用，不自动删——避免误伤同域不同书源）
 * 返回 [{host, urls:[]}]，仅供人工/管理台复核
 */
function domainVariants(sources) {
  const byHost = new Map()
  for (const s of sources) {
    const h = normalizeHost(s.bookSourceUrl)
    if (!h) continue
    if (!byHost.has(h)) byHost.set(h, [])
    byHost.get(h).push(s.bookSourceUrl)
  }
  return Array.from(byHost.entries())
    .filter(([, urls]) => urls.length > 1)
    .map(([host, urls]) => ({ host, urls }))
}

module.exports = { dedupeSources, domainVariants, better, normalizeHost }
