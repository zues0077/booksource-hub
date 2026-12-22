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
    poolItem: (kind, id) => call('/api/pool/item?' + new URLSearchParams({ kind, id })),
    collect: (body) => call('/api/collect', { method: 'POST', body: body || {} }),
    check: (body) => call('/api/check', { method: 'POST', body: body || {} }),
    checkRss: (body) => call('/api/check/rss', { method: 'POST', body: body || {} }),
    checkRules: (body) => call('/api/check/rules', { method: 'POST', body: body || {} }),
    publish: () => call('/api/publish', { method: 'POST', body: {} }),
    logs: (n, level) => call('/api/logs' + (n || level ? ('?' + new URLSearchParams({ n: n || 200, level: level || '' })) : '')),
    getConfig: () => call('/api/config'),
    saveConfig: (config) => call('/api/config', { method: 'POST', body: { config: config } }),
    testProxy: (body) => call('/api/proxy/test', { method: 'POST', body: body || {} }),
    testToken: (body) => call('/api/token/test', { method: 'POST', body: body || {} }),
    testMirror: (body) => call('/api/mirror/test', { method: 'POST', body: body || {} }),
    upstreams: () => call('/api/upstreams'),
    saveUpstream: (u) => call('/api/upstreams', { method: 'POST', body: { upstream: u } }),
    deleteUpstream: (id) => call('/api/upstreams/delete', { method: 'POST', body: { id } }),
    testUpstream: (u) => call('/api/upstreams/test', { method: 'POST', body: { upstream: u } }),
    discoverProbe: (url) => call('/api/discover/probe', { method: 'POST', body: { url } }),
    discoverProviders: () => call('/api/discover/providers'),
    discoverRun: (provider, opts) => call('/api/discover/run', { method: 'POST', body: { provider, opts } }),
    candidates: () => call('/api/candidates'),
    candApprove: (id) => call('/api/candidates/approve', { method: 'POST', body: { id } }),
    candReject: (id) => call('/api/candidates/reject', { method: 'POST', body: { id } }),
    poolMark: (body) => call('/api/pool/mark', { method: 'POST', body }),
    legadoReport: (body) => call('/api/legado/report', { method: 'POST', body }),
    legadoErrors: () => call('/api/legado/errors'),
    legadoClear: (body) => call('/api/legado/clear', { method: 'POST', body }),
    legadoPull: (body) => call('/api/legado/pull', { method: 'POST', body: body || {} }),
    legadoPullStatus: () => call('/api/legado/pull/status'),
    legadoDevicePull: (body) => call('/api/legado/device/pull', { method: 'POST', body: body || {} }),
    poolUnmark: (body) => call('/api/pool/unmark', { method: 'POST', body }),
    poolDelete: (body) => call('/api/pool/delete', { method: 'POST', body }),
  poolBlacklistRemove: (body) => call('/api/pool/blacklist-and-remove', { method: 'POST', body }),
    poolTrash: () => call('/api/pool/trash'),
    poolRestore: (trashId) => call('/api/pool/restore', { method: 'POST', body: { trashId } }),
    poolAdd: (body) => call('/api/pool/add', { method: 'POST', body }),
    importData: (body) => call('/api/import', { method: 'POST', body }),
    poolEdit: (body) => call('/api/pool/edit', { method: 'POST', body }),
    blacklist: () => call('/api/blacklist'),
    blacklistAdd: (kind, value) => call('/api/blacklist/add', { method: 'POST', body: { kind, value } }),
    blacklistRemove: (kind, value) => call('/api/blacklist/remove', { method: 'POST', body: { kind, value } }),
    blacklistTest: (url) => call('/api/blacklist/test', { method: 'POST', body: { url } }),
    approveBatch: (body) => call('/api/pool/approve-batch', { method: 'POST', body }),
    dedupeReview: () => call('/api/dedupe/review'),
    dedupeResolve: (body) => call('/api/dedupe/resolve', { method: 'POST', body }),
    dedupeAuto: (body) => call('/api/dedupe/auto', { method: 'POST', body }),
    dedupeReport: () => call('/api/dedupe/report'),
    dedupeUndo: () => call('/api/dedupe/undo', { method: 'POST', body: {} }),
    dedupeMarkGray: (pairs) => call('/api/dedupe/mark-gray', { method: 'POST', body: { pairs } }),
    dedupeClearGray: (urls) => call('/api/dedupe/clear-gray', { method: 'POST', body: { urls } }),
    facets: (params) => call('/api/facets' + (params ? '?' + params : '')),
    facetsSummary: () => call('/api/facets/summary'),
    publishTags: () => call('/api/publish/tags'),
    governanceOverview: () => call('/api/governance/overview'),
    suggestCategory: (id) => call('/api/classify/suggest', { method: 'POST', body: { id } }),
    setCategory: (id, manual) => call('/api/pool/category', { method: 'POST', body: { id, manual } }),
    cleanupData: (body) => call('/api/maintenance/cleanup', { method: 'POST', body: body || {} }),
    notifyTest: () => call('/api/notify/test', { method: 'POST', body: {} }),
    publishPreview: () => call('/api/publish/preview', { method: 'POST', body: {} }),
    taskStatus: () => call('/api/task/status'),
    taskCancel: () => call('/api/task/cancel', { method: 'POST', body: {} }),
    statsPublishAccess: () => call('/api/stats/publish-access'),
    proxyHealth: () => call('/api/proxy/health'),
    healthEvidence: () => call('/api/health/evidence'),
    changesSummary: () => call('/api/changes/summary'),
    trend: (params) => call('/api/trend' + (params ? ('?' + new URLSearchParams(params)) : '')),
    backupList: () => call('/api/backup/list'),
    backupRestore: (file) => call('/api/backup/restore', { method: 'POST', body: { file } }),
    backupExport: () => call('/api/backup/export'),
    events: function (onMsg) {
      const es = new EventSource('/api/events')
      es.onmessage = (e) => { try { onMsg(JSON.parse(e.data)) } catch (_) {} }
      return es
    }
  }

  global.api = api
})(window)
