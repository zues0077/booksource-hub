/* booksource-hub 管理台主逻辑（零依赖原生 JS） */
(function () {
  'use strict'
  const $ = id => document.getElementById(id)
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

  let toastTimer = null
  function toast(msg) {
    const t = $('toast'); t.textContent = msg; t.classList.add('show')
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2600)
  }

  const MEDIA = { text: '文本', audio: '有声', comic: '漫画', video: '视频', file: '文件' }
  const MEDIA_BADGE = { text: 'gray', audio: 'brand', comic: 'brand', video: 'brand', file: 'gray' }
  const STATUS_MAP = {
    ok: ['正常', 'ok'], weak: ['迟缓', 'warn'], blocked: ['受限', 'warn'],
    pending: ['未测', 'gray'], dead: ['失效', 'fail'], invalid: ['无效', 'fail'],
    uncheckable: ['待测不出', 'gray'], unsupported: ['不支持', 'gray'],
    js_error: ['JS错误', 'fail'], needs_interaction: ['需交互', 'warn'], static_suspect: ['疑似静态', 'warn']
  }
  function statusBadge(st) {
    const [label, cls] = STATUS_MAP[st] || [st || '未知', 'gray']
    return `<span class="badge ${cls}">${esc(label)}</span>`
  }

  // ---------- 主题 ----------
  const savedTheme = localStorage.getItem('bsh-theme') || 'light'
  document.documentElement.setAttribute('data-theme', savedTheme)
  $('themeBtn').onclick = () => {
    const cur = document.documentElement.getAttribute('data-theme')
    const next = cur === 'dark' ? 'light' : 'dark'
    document.documentElement.setAttribute('data-theme', next)
    localStorage.setItem('bsh-theme', next)
    $('themeBtn').textContent = next === 'dark' ? '☀️ 切换主题' : '🌙 切换主题'
  }
  $('themeBtn').textContent = savedTheme === 'dark' ? '☀️ 切换主题' : '🌙 切换主题'

  // ---------- 导航（hash 路由） ----------
  const VIEWS = ['overview', 'sources', 'subscriptions', 'rules', 'publish', 'settings', 'logs']
  function switchView(v) {
    if (!VIEWS.includes(v)) v = 'overview'
    document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === v))
    document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v))
    if (location.hash !== '#' + v) location.hash = v
    // 进入页面时加载数据
    if (v === 'overview') loadOverview()
    if (v === 'sources') loadSources()
    if (v === 'subscriptions') loadSubs()
    if (v === 'rules') loadRules()
    if (v === 'settings') loadConfig()
    if (v === 'logs') loadLogs()
  }
  document.querySelectorAll('.nav-item').forEach(n => n.onclick = () => switchView(n.dataset.view))
  window.addEventListener('hashchange', () => switchView((location.hash || '').slice(1)))

  // ---------- 连接状态 ----------
  async function ping() {
    const r = await api.health()
    $('connDot').classList.toggle('on', !!r.ok)
    $('connText').textContent = r.ok ? `已连接 · v${r.version}` : '未连接'
  }

  // ---------- 总览 ----------
  async function loadOverview() {
    const r = await api.stats()
    if (!r.ok) { toast('统计加载失败：' + r.error); return }
    const cards = [
      ['书源', r.sources], ['订阅源', r.subscriptions], ['规则', r.rules || 0],
      ['正常源', (r.byStatus && r.byStatus.ok) || 0], ['待处理', (r.byStatus && r.byStatus.pending) || 0]
    ]
    $('ovStats').innerHTML = cards.map(([l, n]) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('')
    const media = r.byMedia || {}, aud = r.byAudience || {}, tags = r.byTag || {}
    const parts = []
    parts.push('类型：' + Object.entries(media).map(([k, v]) => `${MEDIA[k] || k} ${v}`).join(' · '))
    parts.push('受众：' + Object.entries(aud).map(([k, v]) => `${({ adult: '成人', female: '女频', general: '普通' }[k] || k)} ${v}`).join(' · '))
    const tagTop = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(' · ')
    parts.push('常见标签：' + (tagTop || '无'))
    $('ovDist').innerHTML = parts.map(p => `<div style="margin:6px 0">${esc(p)}</div>`).join('')
  }
  $('btnRefresh').onclick = loadOverview

  async function runAction(btn, fn, label) {
    btn.disabled = true; const old = btn.textContent; btn.textContent = '处理中…'
    $('actionResult').textContent = label + ' 进行中…'
    try {
      const r = await fn()
      $('actionResult').textContent = r.ok ? JSON.stringify(r, null, 2).slice(0, 400) : ('失败：' + r.error)
      toast(r.ok ? label + '完成' : label + '失败')
    } catch (e) { $('actionResult').textContent = '异常：' + e.message }
    btn.disabled = false; btn.textContent = old
  }
  $('btnCollect').onclick = e => runAction(e.target, () => api.collect({}), '采集')
  $('btnCheck').onclick = e => runAction(e.target, () => api.check({ limit: 20 }), '测活')
  $('btnPublish').onclick = e => runAction(e.target, () => api.publish(), '发布')

  // 启动
  ping()
  loadOverview()
  // SSE 实时日志（视图数据的首次加载统一交给文件末尾的 switchView）
  try {
    api.events(msg => { if (msg && $('logLive') && $('logLive').checked) appendLog(msg) })
  } catch (e) {}

  function appendLog(msg) {
    const box = $('logBox')
    const lv = msg.level || 'info'
    const line = document.createElement('div')
    line.className = 'lv-' + lv
    line.textContent = `[${msg.time || new Date().toLocaleTimeString()}] [${msg.module || ''}] ${msg.msg || ''}`
    box.appendChild(line)
    if (box.childNodes.length > 500) box.removeChild(box.firstChild)
    box.scrollTop = box.scrollHeight
  }

  // ===== 书源列表 =====
  const src = { srcOffset: 0, srcType: '', srcAudience: '', q: '', status: '' }
  function loadSources() {
    const params = { kind: 'sources', limit: srcState.limit, offset: src.srcOffset }
    if (src.q) params.q = src.q
    if (src.srcType) params.type = src.srcType
    if (src.srcAudience) params.audience = src.srcAudience
    if (src.srcTag) params.tag = src.srcTag
    if (src.status) params.status = src.status
    return api.pool(params).then(r => {
      if (!r.ok) { toast('书源加载失败：' + r.error); return }
      renderSourceTable(r)
      renderSourceTabs()
    })
  }
  const srcState = { limit: 50 }
  function renderSourceTabs() {
    api.stats().then(st => {
      if (!st.ok) return
      const types = [['', '全部'], ...Object.keys(MEDIA).map(k => [k, MEDIA[k]])]
      $('srcTypeTabs').innerHTML = types.map(([k, l]) => {
        const n = k ? ((st.byMedia || {})[k] || 0) : st.sources
        return `<span class="tab ${src.srcType === k ? 'active' : ''}" data-type="${k}">${l} ${n}</span>`
      }).join('')
      $('srcTypeTabs').querySelectorAll('.tab').forEach(el => el.onclick = () => {
        src.srcType = el.dataset.type; src.srcOffset = 0; loadSources()
      })
      const tags = [['', '全部分类'], ['adult', '成人'], ['female', '女频']]
      const noise = /^[\d\s\-._年月]+$/
      Object.entries(st.byTag || {}).filter(([k]) => !noise.test(k) && k.length <= 12)
        .sort((a, b) => b[1] - a[1]).slice(0, 10).forEach(([k, v]) => tags.push([k, `${k}(${v})`]))
      $('srcTagTabs').innerHTML = tags.map(([k, l]) => `<span class="tab ${src.srcAudience === k ? 'active' : ''}" data-a="${k}">${l}</span>`).join('')
      $('srcTagTabs').querySelectorAll('.tab').forEach(el => el.onclick = () => {
        const a = el.dataset.a
        if (a === 'adult' || a === 'female') { src.srcAudience = (src.srcAudience === a ? '' : a); src.srcTag = '' }
        else { src.srcTag = (src.srcTag === a ? '' : a); src.srcAudience = '' }
        src.srcOffset = 0; loadSources()
      })
    })
  }
  function renderSourceTable(r) {
    const rows = (r.items || []).map(s => {
      const mt = (s._meta || {})
      const media = mt.mediaType || 'text'
      const tags = (mt.tags || []).map(t => `<span class="badge gray">${esc(t)}</span>`).join('')
      const st = (mt.health || {}).status || 'pending'
      const lat = (mt.health || {}).latencyMs || 0
      return `<tr><td><div class="name">${esc(s.bookSourceName || '')}</div><div class="url">${esc(s.bookSourceUrl || '')}</div></td>
        <td><span class="badge ${MEDIA_BADGE[media] || 'gray'}">${MEDIA[media] || media}</span></td>
        <td>${tags || '<span class="sub">-</span>'}</td>
        <td>${statusBadge(st)}</td><td class="sub">${lat ? lat + 'ms' : '-'}</td><td class="sub">${esc(mt.source || '')}</td></tr>`
    }).join('')
    $('srcBody').innerHTML = rows || '<tr><td colspan="6" class="empty">暂无数据（可先在总览点「立即采集」）</td></tr>'
    $('srcCount').textContent = `共 ${r.total} 条，当前 ${(r.items || []).length} 条`
    const totalPages = Math.ceil(r.total / srcState.limit) || 1
    const cur = Math.floor(src.srcOffset / srcState.limit) + 1
    $('srcPager').innerHTML = `<button class="ghost" id="srcPrev" ${src.srcOffset <= 0 ? 'disabled' : ''}>上一页</button>
      <span>第 ${cur} / ${totalPages} 页</span>
      <button class="ghost" id="srcNext" ${(src.srcOffset + srcState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
    $('srcPrev').onclick = () => { src.srcOffset = Math.max(0, src.srcOffset - srcState.limit); loadSources() }
    $('srcNext').onclick = () => { src.srcOffset += srcState.limit; loadSources() }
  }
  // 搜索框/状态筛选（防抖）
  let srcTimer = null
  $('srcSearch').oninput = e => { clearTimeout(srcTimer); srcTimer = setTimeout(() => { src.q = e.target.value.trim(); src.srcOffset = 0; loadSources() }, 300) }
  $('srcStatus').onchange = e => { src.status = e.target.value; src.srcOffset = 0; loadSources() }
  $('srcCheck').onclick = async e => {
    e.target.disabled = true; toast('开始测活当前页（前 20 条）…')
    const r = await api.check({ limit: 20 })
    toast(r.ok ? `测活完成：${JSON.stringify(r.summary || {})}` : ('失败：' + r.error))
    e.target.disabled = false; loadSources(); loadOverview()
  }

  // ===== 订阅源 =====
  const sub = { offset: 0, q: '' }
  const subState = { limit: 50 }
  function loadSubs() {
    const params = { kind: 'subscriptions', limit: subState.limit, offset: sub.offset }
    if (sub.q) params.q = sub.q
    return api.pool(params).then(r => {
      if (!r.ok) { toast('订阅源加载失败：' + r.error); return }
      const rows = (r.items || []).map(s => {
        const h = (s._meta || {}).rssHealth || {}
        return `<tr><td>${esc(s.sourceName || '')}</td><td><div class="url">${esc(s.sourceUrl || '')}</div></td>
          <td><span class="badge gray">${esc(s.sourceGroup || '-')}</span></td><td>${statusBadge(h.status || 'pending')}</td></tr>`
      }).join('')
      $('subBody').innerHTML = rows || '<tr><td colspan="4" class="empty">暂无订阅源</td></tr>'
      $('subCount').textContent = `共 ${r.total} 条`
      const pages = Math.ceil(r.total / subState.limit) || 1
      $('subPager').innerHTML = `<button class="ghost" id="subPrev" ${sub.offset <= 0 ? 'disabled' : ''}>上一页</button>
        <span>第 ${Math.floor(sub.offset / subState.limit) + 1} / ${pages} 页</span>
        <button class="ghost" id="subNext" ${(sub.offset + subState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
      $('subPrev').onclick = () => { sub.offset = Math.max(0, sub.offset - subState.limit); loadSubs() }
      $('subNext').onclick = () => { sub.offset += subState.limit; loadSubs() }
    })
  }
  let subTimer = null
  $('subSearch').oninput = e => { clearTimeout(subTimer); subTimer = setTimeout(() => { sub.q = e.target.value.trim(); sub.offset = 0; loadSubs() }, 300) }
  $('subCheck').onclick = async e => {
    e.target.disabled = true; toast('开始测活订阅源…')
    const r = await api.checkRss({})
    toast(r.ok ? `完成：${JSON.stringify(r.summary || {})}` : ('失败：' + r.error))
    e.target.disabled = false; loadSubs()
  }

  // ===== 规则 =====
  const rule = { offset: 0, q: '' }
  const ruleState = { limit: 50 }
  function loadRules() {
    const params = { kind: 'rules', limit: ruleState.limit, offset: rule.offset }
    if (rule.q) params.q = rule.q
    return api.pool(params).then(r => {
      if (!r.ok) { toast('规则加载失败：' + r.error); return }
      const rows = (r.items || []).map(x => {
        const h = (x._meta || {}).ruleHealth || {}
        const scope = [x.scopeTitle && '标题', x.scopeContent && '正文'].filter(Boolean).join('/') || '-'
        return `<tr><td>${esc(x.name || '(未命名)')}</td><td><span class="badge gray">${esc(x.group || '-')}</span></td>
          <td>${x.isRegex ? '<span class="badge brand">正则</span>' : '<span class="badge gray">文本</span>'}</td>
          <td class="sub">${scope}</td><td>${statusBadge(h.status || 'pending')}</td></tr>`
      }).join('')
      $('ruleBody').innerHTML = rows || '<tr><td colspan="5" class="empty">暂无规则</td></tr>'
      $('ruleCount').textContent = `共 ${r.total} 条`
      const pages = Math.ceil(r.total / ruleState.limit) || 1
      $('rulePager').innerHTML = `<button class="ghost" id="rulePrev" ${rule.offset <= 0 ? 'disabled' : ''}>上一页</button>
        <span>第 ${Math.floor(rule.offset / ruleState.limit) + 1} / ${pages} 页</span>
        <button class="ghost" id="ruleNext" ${(rule.offset + ruleState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
      $('rulePrev').onclick = () => { rule.offset = Math.max(0, rule.offset - ruleState.limit); loadRules() }
      $('ruleNext').onclick = () => { rule.offset += ruleState.limit; loadRules() }
    })
  }
  let ruleTimer = null
  $('ruleSearch').oninput = e => { clearTimeout(ruleTimer); ruleTimer = setTimeout(() => { rule.q = e.target.value.trim(); rule.offset = 0; loadRules() }, 300) }
  $('ruleCheck').onclick = async e => {
    e.target.disabled = true; toast('开始检测规则（语法校验）…')
    const r = await api.checkRules({})
    toast(r.ok ? `完成：${JSON.stringify(r.summary || {})}` : ('失败：' + r.error))
    e.target.disabled = false; loadRules()
  }

  // ===== 发布 =====
  $('pubBtn').onclick = async e => {
    e.target.disabled = true
    const r = await api.publish()
    if (!r.ok) { $('pubResult').textContent = '失败：' + r.error }
    else {
      const urls = r.urls || {}
      $('pubResult').innerHTML = `<div>发布成功：${esc((r.manifest && r.manifest.release_id) || '')}</div>
        <div style="margin-top:10px">${Object.entries(urls).map(([k, v]) => `<div style="margin:4px 0"><b>${esc(k)}</b>: <code>${esc(v)}</code></div>`).join('')}</div>
        <div class="sub" style="margin-top:10px">把 sources/rss/rules 的 URL 填进手机 Legado APP 的网络导入/规则订阅即可。</div>`
      toast('发布完成')
    }
    e.target.disabled = false
  }

  // ===== 设置 =====
  // 配置分组定义：路径 + 标签 + 类型（密码字段特殊处理，打码值不回写）
  const CFG_FIELDS = [
    { g: '采集', items: [
      ['collect.intervalHours', '采集间隔(小时)', 'number'], ['collect.timeoutMs', '采集超时(ms)', 'number'],
      ['collect.workers', '并发数', 'number'], ['collect.proxy', '代理地址', 'text'], ['collect.mirror', '镜像列表(JSON数组)', 'json']
    ]},
    { g: '测活', items: [
      ['check.intervalHours', '测活间隔(小时)', 'number'], ['check.depth', '测活深度(search/full)', 'text'],
      ['check.workers', '并发数', 'number'], ['check.timeoutMs', '请求超时(ms)', 'number'],
      ['check.jitterMs', '源间抖动(ms)', 'number'], ['check.verifiedTtlDays', '已验证有效期(天)', 'number'],
      ['check.staticListCheck', '静态列表探测', 'bool']
    ]},
    { g: '调度', items: [
      ['scheduler.enabled', '启用定时调度', 'bool'], ['scheduler.publishIntervalHours', '发布间隔(小时)', 'number'],
      ['scheduler.checkRssIntervalHours', '订阅测活间隔(小时)', 'number']
    ]},
    { g: '推送', items: [
      ['push.mode', '推送模式(api)', 'text'], ['push.publishBaseUrl', '发布基础URL', 'text'],
      ['push.legado.baseUrl', 'Legado 服务地址', 'text'], ['push.legado.password', 'Legado 密码', 'password'],
      ['push.legado.onlyVerified', '仅推送已验证源', 'bool']
    ]},
    { g: '鉴权', items: [['auth.user', '管理用户名', 'text'], ['auth.password', '管理密码', 'password']] }
  ]
  function getPath(obj, p) { return p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj) }
  function setPath(obj, p, v) { const ks = p.split('.'); let o = obj; for (let i = 0; i < ks.length - 1; i++) { if (!o[ks[i]] || typeof o[ks[i]] !== 'object') o[ks[i]] = {}; o = o[ks[i]] } o[ks[ks.length - 1]] = v }
  let cfgCache = null
  async function loadConfig() {
    const r = await api.getConfig()
    if (!r.ok) { $('cfgGrid').innerHTML = '<div class="card">配置加载失败：' + esc(r.error) + '</div>'; return }
    cfgCache = r.config
    $('cfgGrid').innerHTML = CFG_FIELDS.map(group => `<div class="card"><h3>${group.g}</h3>${group.items.map(([path, label, type]) => {
      let v = getPath(cfgCache, path)
      let input
      if (type === 'bool') input = `<select data-path="${path}"><option value="true" ${v ? 'selected' : ''}>开</option><option value="false" ${!v ? 'selected' : ''}>关</option></select>`
      else if (type === 'json') input = `<textarea data-path="${path}" rows="2">${esc(JSON.stringify(v || []))}</textarea>`
      else input = `<input data-path="${path}" type="${type === 'password' ? 'text' : (type === 'number' ? 'number' : 'text')}" value="${esc(v == null ? '' : v)}">`
      return `<div class="field"><label>${label}</label>${input}</div>`
    }).join('')}</div>`).join('')
  }
  $('saveCfg').onclick = async () => {
    const patch = {}
    $('cfgGrid').querySelectorAll('[data-path]').forEach(el => {
      const path = el.dataset.path
      const field = CFG_FIELDS.flatMap(g => g.items).find(i => i[0] === path)
      let v = el.value
      if (field && field[2] === 'bool') v = v === 'true'
      else if (field && field[2] === 'number') v = Number(v)
      else if (field && field[2] === 'json') { try { v = JSON.parse(v) } catch (e) { toast(path + ' 不是合法 JSON'); return } }
      // 密码：打码值未改动则跳过
      if (field && field[2] === 'password' && v === '********') return
      setPath(patch, path, v)
    })
    const r = await api.saveConfig(patch)
    toast(r.ok ? '设置已保存并重载' : ('保存失败：' + r.error))
    if (r.ok) loadConfig()
  }

  // ===== 日志 =====
  async function loadLogs() {
    const lv = $('logLevel').value
    const r = await api.logs(200, lv)
    if (!r.ok) { toast('日志加载失败：' + r.error); return }
    $('logBox').innerHTML = ''
    ;(r.items || []).forEach(m => appendLog(m))
  }
  $('logReload').onclick = loadLogs
  $('logLevel').onchange = loadLogs

  // 首次加载当前 hash 视图的数据（前面 switchView 已处理 overview 之外；这里补一次确保 tab 渲染）
  if (VIEWS.includes(initial)) switchView(initial)
})()
