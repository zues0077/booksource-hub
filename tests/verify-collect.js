'use strict'
/** 真实采集端到端验证（低频只读）：跑 1 书源 + 1 规则 + 1 订阅源上游 */
const collector = require('../src/core/collector')
const store = require('../src/core/store')
const cfg = require('../config/config.default.json')
store.setDataDir(require('path').join(__dirname, '..', 'data'))
store.ensureDirs()
const state = store.loadState()

const ups = [
  { id: 'verify-purify', name: 'tickmao purify', type: 'jsdelivr', url: 'https://cdn.jsdelivr.net/gh/tickmao/Novel@master/rules/legado/purify.json', kind: 'replaceRule', enabled: true },
  { id: 'verify-entry', name: 'funread entry', type: 'json', url: 'https://farfarfun-read.github.io/funread-cache/dist/entry.json', kind: 'rssSource', enabled: true }
]

;(async () => {
  for (const up of ups) {
    const t0 = Date.now()
    const r = await collector.collectOne(up, cfg.collect, state)
    console.log(JSON.stringify({
      id: up.id, ok: r.ok, error: r.error || '', added: r.added || 0,
      failed: r.failed || 0, items: (r.items || []).length,
      first: r.items && r.items[0] ? (r.items[0].name || r.items[0].sourceName || r.items[0].pattern || '') : '',
      ms: Date.now() - t0
    }))
  }
})()
