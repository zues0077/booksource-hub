/* booksource-hub 前端 API 封装：fetch + SSE，零依赖 */
(function (global) {
  'use strict'

  async function call(path, options) {
    const opt = options || {}
    const init = { method: opt.method || 'GET', headers: { 'Accept': 'application/json' } }
    if (opt.body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(opt.body)
    }
    if (opt.signal) init.signal = opt.signal
    try {
      const res = await fetch(path, init)
      const data = await res.json().catch(() => ({}))
      if (!res.ok) return { ok: false, error: data.error || ('HTTP ' + res.status) }
      return data
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) }
    }
  }

  const api = {
    health: () => call('/api/health'),
    stats: () => call('/api/stats'),
    pool: (params) => call('/api/pool' + (params ? ('?' + new URLSearchParams(params)) : '')),
    collect: (body) => call('/api/collect', { method: 'POST', body: body || {} }),
    check: (body) => call('/api/check', { method: 'POST', body: body || {} }),
    checkRss: (body) => call('/api/check/rss', { method: 'POST', body: body || {} }),
    checkRules: (body) => call('/api/check/rules', { method: 'POST', body: body || {} }),
    publish: () => call('/api/publish', { method: 'POST', body: {} }),
    logs: (n, level) => call('/api/logs' + (n || level ? ('?' + new URLSearchParams({ n: n || 200, level: level || '' })) : '')),
    getConfig: () => call('/api/config'),
    saveConfig: (config) => call('/api/config', { method: 'POST', body: { config: config } }),
    events: function (onMsg) {
      const es = new EventSource('/api/events')
      es.onmessage = (e) => { try { onMsg(JSON.parse(e.data)) } catch (_) {} }
      return es
    }
  }

  global.api = api
})(window)
