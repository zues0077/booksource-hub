'use strict'
/**
 * 可插拔分类纠错接口。
 * 默认规则增强版：除 group 关键词外，再扫 name / url / 规则内容补判。
 * setClassifier(fn) 留插槽，后期接 AI 只换一个函数，不动业务代码。
 */

let provider = null

/** 规则增强版：返回建议分类（只建议，不自动应用） */
function ruleSuggest(source) {
  const s = source || {}
  const text = [s.bookSourceName, s.bookSourceUrl, s.bookSourceGroup,
    s.searchUrl, s.exploreUrl,
    s.ruleSearch && JSON.stringify(s.ruleSearch), s.ruleBookInfo && JSON.stringify(s.ruleBookInfo)
  ].filter(Boolean).join(' ').toLowerCase()
  const suggestions = {}
  // 媒体类型：规则内容/URL 里的强特征
  if (/manga|manhua|漫画|漫畫|comic/.test(text)) suggestions.mediaType = 'comic'
  else if (/ting shu|听书|有声|audio|mp3|tts/.test(text)) suggestions.mediaType = 'audio'
  else if (/video|影视|视频/.test(text)) suggestions.mediaType = 'video'
  // 受众
  if (/成人|18\+|r18|nsfw|福利|porn|adult/.test(text)) suggestions.audience = 'adult'
  else if (/女频|女頻|言情|female/.test(text)) suggestions.audience = 'female'
  else suggestions.audience = 'general'
  // 标签
  const tags = []
  if (/漫画|comic/.test(text)) tags.push('漫画')
  if (/有声|听书|audio/.test(text)) tags.push('有声')
  if (/免费|free/.test(text)) tags.push('免费')
  suggestions.tags = tags
  suggestions._source = 'rule'
  return suggestions
}

/**
 * 对外建议接口。若设置过 provider（AI 等）则调用之，失败回退规则版。
 */
async function suggestCategory(source) {
  const fallback = ruleSuggest(source)
  if (typeof provider === 'function') {
    try {
      const r = await provider(source)
      if (r && typeof r === 'object') return Object.assign({ _source: 'provider' }, r)
    } catch (e) { /* provider 失败回退规则版 */ }
  }
  return fallback
}

/** 插槽：传入 async(source)->suggestion 的函数，传 null 恢复规则版 */
function setClassifier(fn) {
  provider = typeof fn === 'function' ? fn : null
}

module.exports = { suggestCategory, setClassifier, ruleSuggest }
