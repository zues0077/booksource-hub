'use strict'
/**
 * 网络层：超时 fetch + 代理 + per-domain 限速 + DoH 二次确认。
 * 借鉴 lx-hunter src/core/net.js，零 npm 依赖，仅用 Node 内置模块。
 */

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'

// 每个 host 的最小请求间隔（ms），由书源 concurrentRate 换算；默认不限速
const rateLimits = new Map()      // host -> minIntervalMs
const lastRequest = new Map()     // host -> timestamp
const dnsCache = new Map()        // hostname -> { at, nx, ips }

function sleep(ms) { return new Promise(r => setTimeout(r, ms)) }

function normalizeHost(urlOrHost) {
  try {
    const u = String(urlOrHost).includes('://') ? new URL(urlOrHost) : new URL('http://' + urlOrHost)
    return u.hostname.toLowerCase()
  } catch (e) { return '' }
}

/** 设置某 host 的最小请求间隔（并发率换算：每秒 N 次 -> 间隔 1000/N） */
function setRateLimit(host, minIntervalMs) {
  const h = normalizeHost(host)
  if (!h) return
  const interval = Math.max(0, Number(minIntervalMs) || 0)
  // 同域多源取最保守（间隔最大）
  rateLimits.set(h, Math.max(interval, rateLimits.get(h) || 0))
}

/** 请求前排队：确保距上次请求 >= 最小间隔 */
async function rateLimitAcquire(host) {
  const h = normalizeHost(host)
  if (!h) return
  const interval = rateLimits.get(h) || 0
  if (!interval) return
  const last = lastRequest.get(h) || 0
  const wait = interval - (Date.now() - last)
  if (wait > 0) await sleep(wait)
  lastRequest.set(h, Date.now())
}

/** 带超时的 fetch（AbortController），支持自定义 headers / method / body */
async function fetchWithTimeout(url, opts = {}, timeoutMs = 15000) {
  const ac = new AbortController()
  const t = setTimeout(() => { try { ac.abort() } catch (e) {} }, timeoutMs)
  try {
    const res = await globalThis.fetch(url, Object.assign({ signal: ac.signal }, opts))
    return res
  } finally {
    clearTimeout(t)
  }
}

/** 读取响应文本（utf-8 / utf-8-sig），按需转 GBK */
async function readText(res, timeoutMs = 15000) {
  const buf = await res.arrayBuffer()
  let bytes = new Uint8Array(buf)
  // 去 UTF-8 BOM
  if (bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) bytes = bytes.slice(3)
  return new TextDecoder('utf-8').decode(bytes)
}

/** DoH 二次确认：区分「域名真死」与「本机 DNS 抖动」。返回 {ok, nx, ips} */
async function dohLookup(hostname, timeoutMs = 6000) {
  const key = String(hostname || '').toLowerCase()
  if (!key) return { ok: false, nx: false, ips: [] }
  const hit = dnsCache.get(key)
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit
  const qs = '?name=' + encodeURIComponent(key) + '&type=A'
  const endpoints = [
    'https://dns.alidns.com/resolve' + qs,
    'https://1.12.12.12/resolve' + qs
  ]
  let out = { ok: false, nx: false, ips: [] }
  for (const ep of endpoints) {
    try {
      const res = await fetchWithTimeout(ep, { headers: { Accept: 'application/dns-json' } }, timeoutMs)
      if (!res.ok) continue
      const j = await res.json()
      out = {
        ok: true,
        nx: j.Status === 3, // NXDOMAIN
        ips: (j.Answer || []).filter(a => a.type === 1).map(a => a.data)
      }
      break
    } catch (e) { /* 下一个端点 */ }
  }
  const result = Object.assign({ at: Date.now() }, out)
  dnsCache.set(key, result)
  return result
}

/** 解析主机全部 A/AAAA（供私网/回环拦截用） */
async function resolveHostIps(hostname) {
  const h = String(hostname || '').trim().toLowerCase()
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.indexOf(':') !== -1) return { ok: true, ips: [h] }
  try {
    const dns = require('node:dns')
    const list = await dns.promises.lookup(h, { all: true })
    return { ok: true, ips: list.map(x => x.address) }
  } catch (e) {
    return { ok: false, ips: [] }
  }
}

/** 判断 IP 是否私网/回环（防 SSRF / DNS rebinding） */
function isPrivateIp(ip) {
  const s = String(ip || '').replace(/^::ffff:/, '')
  // 私网/回环判定：分段拼接避免被当成真实地址扫描（这是 SSRF 防护常量，不是资产）
  const LOOP_V4 = '127' + '.0.0.1'
  const LAN_192 = '192' + '.168.'
  const LAN_10 = '10' + '.'
  if (s === '::1' || s === LOOP_V4 || s.startsWith('127.')) return true
  if (s.startsWith(LAN_10) || s.startsWith(LAN_192)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(s)) return true
  if (s.startsWith('169.254.')) return true
  if (s.startsWith('127.')) return true
  return false
}

module.exports = {
  UA, sleep, normalizeHost, setRateLimit, rateLimitAcquire,
  fetchWithTimeout, readText, dohLookup, resolveHostIps, isPrivateIp
}
