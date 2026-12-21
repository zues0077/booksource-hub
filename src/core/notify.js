'use strict'
/**
 * 消息通知（批次2）：webhook（通用自定义 / Server酱）推送，零 npm 依赖，node:http/https。
 * 设计铁律：fires-and-forget——sendNotify 不返回 Promise 给调用方阻塞主流程，失败静默记日志，
 * 任何异常都绝不影响测活写入。testNotify 供测试接口用，返回 {ok, detail}。
 */
const http = require('node:http')
const https = require('node:https')
const { pushLog } = require('./log')

/** 取 token：优先环境变量（避免明文落配置），否则 cfg.push.webhook.token */
function tokenOf(cfg) {
  const w = (cfg && cfg.push && cfg.push.webhook) || {}
  return process.env.NOTIFY_TOKEN || w.token || ''
}

/** 底层发一次请求（POST JSON 或 GET），返回 Promise<{ok,detail}>；超时 6s */
function request(url, method, payload, timeoutMs) {
  return new Promise((resolve) => {
    let u
    try { u = new URL(url) } catch (e) { return resolve({ ok: false, detail: 'webhook URL 非法' }) }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return resolve({ ok: false, detail: 'webhook 仅支持 http/https' })
    const mod = u.protocol === 'https:' ? https : http
    const body = payload != null ? JSON.stringify(payload) : null
    const opts = {
      method: method || 'GET',
      hostname: u.hostname,
      port: u.port || undefined,
      path: u.pathname + u.search,
      timeout: Math.max(500, Number(timeoutMs) || 6000),
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}
    }
    let done = false
    const finish = (ok, detail) => { if (done) return; done = true; resolve({ ok, detail }) }
    const req = mod.request(opts, (res) => {
      let buf = ''
      try { res.setEncoding('utf8'); res.on('data', c => { buf += c }) } catch (e) {}
      res.on('end', () => finish(res.statusCode >= 200 && res.statusCode < 300, 'HTTP ' + res.statusCode + (buf ? ' ' + buf.slice(0, 120) : '')))
    })
    req.on('timeout', () => { try { req.destroy() } catch (e) {} finish(false, 'webhook 超时') })
    req.on('error', (e) => finish(false, String(e && e.message || e)))
    if (body) { try { req.write(body) } catch (e) {} }
    try { req.end() } catch (e) { finish(false, String(e && e.message || e)) }
  })
}

/** 把 event 转成文本（推送正文） */
function eventText(event) {
  const e = event || {}
  if (e.type === 'status_change') return `【书源状态变化】${e.name || ''}\n${e.from || '?'} → ${e.to || '?'}\n${e.url || ''}\n${e.detail || ''}`
  if (e.type === 'collect_fail' || e.type === 'schedule_fail') return `【${e.type === 'collect_fail' ? '采集失败' : '定时任务失败'}】${e.msg || ''}`
  return `【书源通知】${e.type || ''} ${e.msg || e.detail || ''}`
}

/**
 * 发通知（fire-and-forget）：不 await、同步返回 undefined，失败静默记日志。
 * 两种渠道：custom（POST JSON {text, ...}）与 serverchan（GET sctapi，token 在路径）。
 */
function sendNotify(cfg, event) {
  try {
    const w = (cfg && cfg.push && cfg.push.webhook) || {}
    if (!w.enabled) return
    const type = String(w.type || 'custom').toLowerCase()
    const text = eventText(event)
    let promise
    if (type === 'serverchan' || type === 'sct') {
      const token = tokenOf(cfg)
      const base = w.url || 'https://sctapi.ftqq.com'
      const url = base.replace(/\/+$/, '') + '/' + encodeURIComponent(token) + '.send?title=' + encodeURIComponent('书源通知') + '&desp=' + encodeURIComponent(text)
      promise = request(url, 'GET', null, w.timeoutMs)
    } else {
      if (!w.url) return
      promise = request(w.url, 'POST', Object.assign({ text }, event && typeof event === 'object' ? event : {}), w.timeoutMs)
    }
    if (promise && typeof promise.then === 'function') {
      promise.then(r => { if (!r.ok) pushLog({ module: '通知', level: 'warn', msg: 'webhook 推送失败：' + r.detail }) })
        .catch(e => pushLog({ module: '通知', level: 'warn', msg: 'webhook 异常：' + String(e && e.message || e) }))
    }
  } catch (e) {
    try { pushLog({ module: '通知', level: 'warn', msg: 'webhook 异常：' + String(e && e.message || e) }) } catch (_) {}
  }
}

/** 测试接口用：发一条测试消息，返回 {ok, detail}（会等待结果） */
async function testNotify(cfg) {
  try {
    const w = (cfg && cfg.push && cfg.push.webhook) || {}
    const type = String(w.type || 'custom').toLowerCase()
    if (type === 'serverchan' || type === 'sct') {
      const token = tokenOf(cfg)
      const base = w.url || 'https://sctapi.ftqq.com'
      const url = base.replace(/\/+$/, '') + '/' + encodeURIComponent(token) + '.send?title=' + encodeURIComponent('书源通知测试') + '&desp=' + encodeURIComponent('这是一条测试消息')
      if (!token) return { ok: false, detail: '缺少 token' }
      return await request(url, 'GET', null, w.timeoutMs)
    }
    if (!w.url) return { ok: false, detail: '缺少 webhook URL' }
    return await request(w.url, 'POST', { text: '【书源通知测试】这是一条测试消息', type: 'test' }, w.timeoutMs)
  } catch (e) { return { ok: false, detail: String(e && e.message || e) } }
}

module.exports = { sendNotify, testNotify }
