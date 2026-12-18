'use strict'
/**
 * 隐私防护纯函数：
 *  1) hasInternalAddressInRules(item) —— 采集入库前识别"规则文本里内嵌内网示例地址"的垃圾/示例源，
 *     避免"网站合集/书架"这类无订阅价值且带局域网示例地址的源被采进来。
 *  2) sanitizeDetail(text) —— 测活错误文本脱敏，把原生 fetch 错误里的本机出口 IP（容器源 IP）
 *     替换成占位符，避免写进 health.detail / 证据 jsonl / 日志后泄露内网拓扑。
 *
 * 判定口径与 net.isPrivateIp 一致（192.168./10./172.16-31./127./169.254./::1）。
 * 两层用途不同：前者是"是否拦截入库"（看规则字段），后者是"文本脱敏"（看任意错误文本）。
 */
const net = require('./net')

const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g
const LOCALHOST_RE = /\blocalhost\b/i

// 三类 item 需要扫描的规则文本字段（归一后实际落库的字段；排除 _meta / 名称 / URL）
const RULE_FIELDS = {
  bookSource: ['searchUrl', 'exploreUrl', 'ruleSearch', 'ruleBookInfo', 'ruleToc', 'ruleContent', 'ruleExplore', 'header', 'jsLib', 'mainJs', 'loginCheckJs', 'bookSourceComment'],
  rssSource: ['sortUrl', 'ruleArticles', 'ruleTitle', 'rulePubDate', 'ruleLink', 'ruleDescription', 'ruleContent'],
  replaceRule: ['pattern', 'replacement', 'excludeScope', 'scope', 'scopeTitle', 'scopeContent']
}

function fieldsFor(kind) {
  return RULE_FIELDS[kind] || RULE_FIELDS.bookSource
}

/** 取一条 item 的规则文本（按 kind 选字段白名单，拼接后返回；非字符串 JSON 序列化） */
function ruleTextOf(item, kind) {
  const it = item || {}
  const parts = []
  for (const k of fieldsFor(kind)) {
    if (!Object.prototype.hasOwnProperty.call(it, k)) continue
    const v = it[k]
    if (v === null || v === undefined) continue
    parts.push(typeof v === 'string' ? v : JSON.stringify(v))
  }
  return parts.join(' ')
}

/**
 * 判断一条采集 item 的规则文本里是否含私网/回环地址或 localhost。
 * 命中即视为"示例源/内网地址源"，采集入库前拦截。
 */
function hasInternalAddressInRules(item, kind) {
  const text = ruleTextOf(item, kind)
  if (!text) return false
  if (/(?:^|[^a-z])localhost(?:$|[^a-z])/i.test(text)) return true
  const ips = text.match(IPV4_RE) || []
  for (const ip of ips) if (net.isPrivateIp(ip)) return true
  return false
}

/**
 * 文本脱敏：把其中的私网/回环 IPv4 地址替换为 <internal-ip>，保留端口等上下文。
 * 用于测活错误详情（原生 fetch message 会带本机出口 IP，如 "from /192.168.0.100 (port 46448)"）。
 */
function sanitizeDetail(text) {
  const s = String(text === null || text === undefined ? '' : text)
  if (!s) return ''
  return s.replace(IPV4_RE, (ip) => (net.isPrivateIp(ip) ? '<internal-ip>' : ip))
}

module.exports = { hasInternalAddressInRules, ruleTextOf, sanitizeDetail, fieldsFor, RULE_FIELDS }
