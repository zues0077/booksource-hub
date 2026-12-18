'use strict'
/**
 * 隐私防护纯函数：把文本里的私网/回环 IP 替换为占位符。
 * 用途：测活错误详情脱敏——原生 fetch 错误会带本机出口 IP（容器源 IP），
 * 如 "from /192.168.0.100 (port 46448)"，写进 health.detail / 证据 jsonl / 日志会泄露内网拓扑。
 * 判定口径与 net.isPrivateIp 一致（192.168./10./172.16-31./127./169.254./::1）。
 */

const net = require('./net')

const IPV4_RE = /\b\d{1,3}(?:\.\d{1,3}){3}\b/g

/**
 * 文本脱敏：把其中的私网/回环 IPv4 地址替换为 <internal-ip>，保留端口等上下文。
 * 公网 IP 原样保留（正常诊断需要）。
 */
function sanitizeDetail(text) {
  const s = String(text === null || text === undefined ? '' : text)
  if (!s) return ''
  return s.replace(IPV4_RE, (ip) => (net.isPrivateIp(ip) ? '<internal-ip>' : ip))
}

module.exports = { sanitizeDetail }
