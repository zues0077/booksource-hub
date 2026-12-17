'use strict'
/**
 * 可插拔分类纠错接口。
 * 默认规则增强版：除 group 关键词外，再扫 name / url / 规则内容补判。
 * setClassifier(fn) 留插槽，后期接 AI 只换一个函数，不动业务代码。
 */

const { pushLog } = require('./log')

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
  // 内容分级：成人（旧称刘备）收敛为 adult；女频靠 facets 题材识别，不占 audience
  const ADULT = /成人|18\+|r18|nsfw|福利|porn|adult|涩漫|色漫|肉漫|🔞|禁漫|色情|黄漫|hentai|18禁|限制级|腐漫|成人向/i
  if (ADULT.test(text)) { suggestions.audience = 'adult'; suggestions.grade = 'adult' }
  else { suggestions.audience = 'general'; suggestions.grade = 'general' }
  // 题材标签建议（女频上位类细分），用可信信号
  const genres = []
  if (/耽美|耽漫|腐漫|主受|主攻|双男主|yaoi|mybl|boylove|ydan|dmxs/.test(text)) genres.push('腐向BL')
  if (/百合|yuri|yamibo/.test(text)) genres.push('百合GL')
  if (/同志|男同|蔷薇/.test(text)) genres.push('同志Gay')
  if (/言情|yqxz/.test(text)) genres.push('言情BG')
  if (genres.length) { suggestions.genre = genres; suggestions.female = true }
  // 标签
  const tags = []
  if (/漫画|漫畫|comic|图源/.test(text)) tags.push('漫画')
  if (/有声|听书|audio|tts/.test(text)) tags.push('有声')
  if (/免费|free/.test(text)) tags.push('免费')
  if (suggestions.grade === 'adult' && !tags.includes('成人')) { tags.push('成人'); tags.push('刘备') }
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
    } catch (e) {
      pushLog({ level: 'warn', scope: 'classifier', msg: 'provider 建议失败，回退规则版：' + (e && e.message ? e.message : String(e)) })
      return Object.assign({}, fallback, { _fallback: true, _source: 'rule' })
    }
  }
  return fallback
}

/** 插槽：传入 async(source)->suggestion 的函数，传 null 恢复规则版 */
function setClassifier(fn) {
  provider = typeof fn === 'function' ? fn : null
}

module.exports = { suggestCategory, setClassifier, ruleSuggest }
