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
  const VIEWS = ['overview', 'sources', 'subscriptions', 'rules', 'upstreams', 'discover', 'governance', 'publish', 'settings', 'logs']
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
    if (v === 'upstreams') loadUpstreamsView()
    if (v === 'discover') { loadCandidates(); loadProviders() }
    if (v === 'governance') loadGovernance()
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
      const mt = s._effective || s._meta || {}
      const media = mt.mediaType || 'text'
      const tags = (mt.tags || []).map(t => `<span class="badge gray">${esc(t)}</span>`).join('')
      const st = (mt.health || (s._meta && s._meta.health) || {}).status || 'pending'
      const lat = ((s._meta && s._meta.health) || {}).latencyMs || 0
      const manual = mt.manual ? '<span class="badge" style="background:#6a5">已改</span>' : ''
      return `<tr><td><div class="name">${esc(s.bookSourceName || '')}</div><div class="url">${esc(s.bookSourceUrl || '')}</div></td>
        <td><span class="badge ${MEDIA_BADGE[media] || 'gray'}">${MEDIA[media] || media}</span> ${manual}</td>
        <td>${tags || '<span class="sub">-</span>'}</td>
        <td>${statusBadge(st)}</td><td class="sub">${lat ? lat + 'ms' : '-'}</td><td class="sub">${esc((s._meta && s._meta.source) || '')}</td>
        <td><button class="ghost" data-src-cat="${esc(s.bookSourceUrl || '')}">改分类</button> ${govButtons('sources', s.bookSourceUrl || '', !!(s.enabled === false || (s._meta && s._meta.manual && s._meta.manual.disabled)))}</td></tr>`
    }).join('')
    $('srcBody').innerHTML = rows || '<tr><td colspan="7" class="empty">暂无数据（可先在总览点「立即采集」）</td></tr>'
    $('srcBody').querySelectorAll('[data-src-cat]').forEach(el => el.onclick = () => editSourceCategory(el.dataset.srcCat, r.items))
    bindGovButtons($('srcBody'), r.items, loadSources)
    $('srcCount').textContent = `共 ${r.total} 条，当前 ${(r.items || []).length} 条`
    const totalPages = Math.ceil(r.total / srcState.limit) || 1
    const cur = Math.floor(src.srcOffset / srcState.limit) + 1
    $('srcPager').innerHTML = `<button class="ghost" id="srcPrev" ${src.srcOffset <= 0 ? 'disabled' : ''}>上一页</button>
      <span>第 ${cur} / ${totalPages} 页</span>
      <button class="ghost" id="srcNext" ${(src.srcOffset + srcState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
    $('srcPrev').onclick = () => { src.srcOffset = Math.max(0, src.srcOffset - srcState.limit); loadSources() }
    $('srcNext').onclick = () => { src.srcOffset += srcState.limit; loadSources() }
  }

  // ---- 治理操作按钮（三类通用）----
  function govButtons(kind, id, isDisabled) {
    const label = isDisabled ? '启用' : '停用'
    return `<button class="ghost" data-gov-toggle="${kind}|${esc(id)}">${label}</button>` +
      ` <button class="ghost" data-gov-note="${kind}|${esc(id)}">备注</button>` +
      ` <button class="ghost" data-gov-ban="${kind}|${esc(id)}">拉黑</button>` +
      ` <button class="ghost" data-gov-del="${kind}|${esc(id)}">删除</button>`
  }
  function bindGovButtons(container, items, refresh) {
    const parse = v => { const i = v.indexOf('|'); return { kind: v.slice(0, i), id: v.slice(i + 1) } }
    const find = (kind, id) => (items || []).find(x => String((x.bookSourceUrl || x.sourceUrl || x.pattern)) === String(id)) || {}
    const sync = async (r) => { if (!r.ok) toast('失败：' + r.error); else { toast('已更新'); refresh && refresh() } }
    container.querySelectorAll('[data-gov-toggle]').forEach(el => el.onclick = async () => {
      const { kind, id } = parse(el.dataset.govToggle)
      const off = !(find(kind, id)._meta && find(kind, id)._meta.manual && find(kind, id)._meta.manual.disabled)
      await sync(await api.poolMark({ kind, id, patch: { disabled: off } }))
    })
    container.querySelectorAll('[data-gov-note]').forEach(el => el.onclick = () => {
      const { kind, id } = parse(el.dataset.govNote)
      const cur = find(kind, id); const m = cur._meta && cur._meta.manual
      const note = prompt('备注（留空清除）：', (m && m.note) || '')
      if (note == null) return
      api.poolMark({ kind, id, patch: { note: note.slice(0, 500) } }).then(sync)
    })
    container.querySelectorAll('[data-gov-ban]').forEach(el => el.onclick = async () => {
      const { kind, id } = parse(el.dataset.govBan)
      const cur = find(kind, id); const m = cur._meta && cur._meta.manual
      const banned = !!(m && m.blacklisted)
      await sync(await api.poolMark({ kind, id, patch: { blacklisted: !banned } }))
    })
    container.querySelectorAll('[data-gov-del]').forEach(el => el.onclick = async () => {
      const { kind, id } = parse(el.dataset.govDel)
      if (!confirm('删除这条？会进回收站，可恢复。')) return
      await sync(await api.poolDelete({ kind, id }))
    })
  }

  // 改分类弹窗：手动覆盖 + 纠错建议（建议需人工确认才应用）
  function editSourceCategory(id, items) {
    const s = (items || []).find(x => x.bookSourceUrl === id) || {}
    const eff = s._effective || {}
    const wrap = document.createElement('div')
    wrap.className = 'card'
    wrap.style.cssText = 'position:fixed;top:80px;left:50%;transform:translateX(-50%);z-index:99;width:520px;background:var(--card,#fff)'
    const mediaOpts = [['text','文本'],['audio','有声'],['comic','漫画'],['video','视频'],['file','文件']]
    const audOpts = [['general','普通'],['female','女频'],['adult','成人']]
    wrap.innerHTML = `<h3>改分类</h3><div class="sub" style="margin-bottom:8px">${esc(s.bookSourceName || id)}</div>
      <div class="field"><label>媒体类型</label><select data-cf="mediaType">${mediaOpts.map(([k,l]) => `<option value="${k}" ${eff.mediaType === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>受众</label><select data-cf="audience">${audOpts.map(([k,l]) => `<option value="${k}" ${eff.audience === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>标签(逗号分隔)</label><input data-cf="tags" value="${esc((eff.tags || []).join(','))}"></div>
      <div id="catSuggest" style="font-size:12px;margin:8px 0;color:var(--muted,#888)"></div>
      <div style="margin-top:10px"><button id="catSave">保存</button>
      <button id="catAi" class="ghost">纠错建议</button>
      ${eff.manual ? '<button id="catReset" class="ghost">恢复自动</button>' : ''}
      <button id="catCancel" class="ghost">取消</button></div>`
    document.body.appendChild(wrap)
    const collect = () => ({
      mediaType: wrap.querySelector('[data-cf="mediaType"]').value,
      audience: wrap.querySelector('[data-cf="audience"]').value,
      tags: wrap.querySelector('[data-cf="tags"]').value
    })
    wrap.querySelector('#catCancel').onclick = () => wrap.remove()
    wrap.querySelector('#catSave').onclick = async () => {
      const rr = await api.setCategory(id, collect())
      toast(rr.ok ? '分类已更新' : ('失败：' + rr.error)); wrap.remove(); loadSources()
    }
    if (wrap.querySelector('#catReset')) wrap.querySelector('#catReset').onclick = async () => {
      const rr = await api.setCategory(id, { clear: true })
      toast(rr.ok ? '已恢复自动分类' : ('失败：' + rr.error)); wrap.remove(); loadSources()
    }
    wrap.querySelector('#catAi').onclick = async () => {
      const box = wrap.querySelector('#catSuggest'); box.textContent = '分析中…'
      const rr = await api.suggestCategory(id)
      if (!rr.ok) { box.textContent = '建议失败：' + rr.error; return }
      const sg = rr.suggestion
      box.innerHTML = `建议：${esc(sg.mediaType || '-')} / ${esc(sg.audience || '-')} / ${esc((sg.tags || []).join(',') || '-')}` +
        ` <button id="catApply" class="ghost">采用</button>（来源：${esc(sg._source || 'rule')}）`
      wrap.querySelector('#catApply').onclick = () => {
        if (sg.mediaType) wrap.querySelector('[data-cf="mediaType"]').value = sg.mediaType
        if (sg.audience) wrap.querySelector('[data-cf="audience"]').value = sg.audience
        if (sg.tags) wrap.querySelector('[data-cf="tags"]').value = sg.tags.join(',')
      }
    }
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
          <td><span class="badge gray">${esc(s.sourceGroup || '-')}</span></td><td>${statusBadge(h.status || 'pending')}</td>
          <td>${govButtons('subscriptions', s.sourceUrl || '', s.enabled === false || !!(s._meta && s._meta.manual && s._meta.manual.disabled))}</td></tr>`
      }).join('')
      $('subBody').innerHTML = rows || '<tr><td colspan="5" class="empty">暂无订阅源</td></tr>'
      bindGovButtons($('subBody'), r.items, loadSubs)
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
          <td class="sub">${scope}</td><td>${statusBadge(h.status || 'pending')}</td>
          <td>${govButtons('rules', x.pattern || '', x.isEnabled === false || !!(x._meta && x._meta.manual && x._meta.manual.disabled))}</td></tr>`
      }).join('')
      $('ruleBody').innerHTML = rows || '<tr><td colspan="6" class="empty">暂无规则</td></tr>'
      bindGovButtons($('ruleBody'), r.items, loadRules)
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

  // ===== 治理（黑名单 / 回收站 / 去重裁决 / 批量审核）=====
  async function loadGovernance() { await Promise.all([loadBlacklist(), loadTrash(), loadDedupe()]) }
  async function loadBlacklist() {
    const r = await api.blacklist()
    if (!r.ok) return
    const dom = (r.domains || []).map(x => `<span class="badge">${esc(x)} <a href="#" data-bl-rm="domain|${esc(x)}">×</a></span>`).join(' ')
    const pat = (r.patterns || []).map(x => `<span class="badge gray">${esc(x)} <a href="#" data-bl-rm="pattern|${esc(x)}">×</a></span>`).join(' ')
    $('blList').innerHTML = `<div>域名：${dom || '<span class="sub">无</span>'}</div><div style="margin-top:6px">模式：${pat || '<span class="sub">无</span>'}</div>`
    $('blList').querySelectorAll('[data-bl-rm]').forEach(a => a.onclick = async e => {
      e.preventDefault(); const i = a.dataset.blRm.indexOf('|')
      await api.blacklistRemove(a.dataset.blRm.slice(0, i), a.dataset.blRm.slice(i + 1)); loadBlacklist()
    })
  }
  $('blAdd').onclick = async () => {
    const v = $('blValue').value.trim(); if (!v) { toast('请输入域名或模式'); return }
    const r = await api.blacklistAdd($('blKind').value, v)
    toast(r.ok ? '已加黑（下次采集生效）' : ('失败：' + r.error)); $('blValue').value = ''; loadBlacklist()
  }
  async function loadTrash() {
    const r = await api.poolTrash()
    const items = r.items || []
    $('trashCount').textContent = `共 ${items.length} 条`
    $('trashList').innerHTML = items.length ? items.map(t => `<div style="margin:3px 0"><span class="badge gray">${esc(t.kind)}</span> ${esc(t.name)} <button class="ghost" data-tr="${t.trashId}">恢复</button></div>`).join('') : '<span class="sub">回收站为空</span>'
    $('trashList').querySelectorAll('[data-tr]').forEach(b => b.onclick = async () => {
      const rr = await api.poolRestore(b.dataset.tr); toast(rr.ok ? '已恢复' : ('失败：' + rr.error)); loadTrash()
    })
  }
  $('trashRefresh').onclick = loadTrash
  async function loadDedupe() {
    const r = await api.dedupeReview()
    if (!r.ok) { $('dedupeBody').innerHTML = '<span class="sub">' + esc(r.error || '暂无') + '</span>'; return }
    const groups = r.groups || []
    $('dedupeCount').textContent = `同域多源 ${groups.length} 组`
    $('dedupeBody').innerHTML = groups.length ? groups.map((g, i) => `<div style="margin:8px 0;padding:8px;border:1px solid var(--border,#ddd);border-radius:6px">
      <b>${esc(g.host)}</b> · ${g.items.length} 条　建议保留：<code>${esc(g.suggested && g.suggested.name || '')}</code>
      ${g.items.map(it => `<div style="margin:3px 0"><label><input type="radio" name="dup-${i}" value="${esc(it.id)}" ${g.suggested && g.suggested.id === it.id ? 'checked' : ''}> ${esc(it.name || it.id)}</label></div>`).join('')}
      <button class="ghost" data-dres="${i}">保留所选·删其余</button></div>`).join('') : '<span class="sub">未发现重复组</span>'
    $('dedupeBody').querySelectorAll('[data-dres]').forEach(b => b.onclick = async () => {
      const i = Number(b.dataset.dres), g = groups[i]
      const sel = $('dedupeBody').querySelector(`input[name="dup-${i}"]:checked`)
      if (!sel) { toast('请先选一条'); return }
      const rr = await api.dedupeResolve({ host: g.host, keep: sel.value, remove: g.items.filter(x => x.id !== sel.value).map(x => x.id) })
      toast(rr.ok ? '已裁决' : ('失败：' + rr.error)); loadDedupe()
    })
  }
  $('dedupeRefresh').onclick = loadDedupe
  $('govApprove').onclick = async e => {
    e.target.disabled = true
    const box = $('govApproveResult'); box.textContent = '批量测活中，可能要几分钟…'
    const r = await api.approveBatch({ limit: 50 })
    e.target.disabled = false
    if (!r.ok) { box.textContent = '失败：' + r.error; return }
    box.innerHTML = `测活 ${r.checked || 0} 条，通过放行 ${r.approved || 0} 条，失败 ${r.failed || 0} 条`
    toast('批量审核完成')
  }

  // ===== 发布 =====
  $('pubBtn').onclick = async e => {
    e.target.disabled = true
    const r = await api.publish()
    if (!r.ok) { $('pubResult').textContent = '失败：' + r.error }
    else {
      const urls = r.urls || {}
      const sub = r.subscribe || {}
      const line = (k, v) => `<div style="margin:4px 0"><b>${esc((sub[k] && sub[k].label) || k)}</b>: <code>${esc(v)}</code></div>`
      $('pubResult').innerHTML = `<div>发布成功：${esc((r.manifest && r.manifest.release_id) || '')}　书源 ${(r.manifest && r.manifest.files && r.manifest.files['sources.json'] && r.manifest.files['sources.json'].count) || 0} 条</div>
        <div style="margin-top:10px">${Object.entries(urls).filter(([k]) => k !== 'manifest').map(([k, v]) => line(k, v)).join('')}</div>
        <div class="sub" style="margin-top:10px">手机 Legado APP 网络导入/规则订阅这些 URL 即可。按类型订阅请选对应分类 URL（如漫画/有声/成人），不想订某类就不订。分类在书源页「改分类」里可随时调。</div>`
      toast('发布完成')
    }
    e.target.disabled = false
  }

  // ===== 上游管理 =====
  let upstreamCache = []
  async function loadUpstreamsView() {
    const r = await api.upstreams()
    if (!r.ok) { toast('上游加载失败：' + r.error); return }
    upstreamCache = r.upstreams || []
    $('upCount').textContent = `共 ${upstreamCache.length} 个上游`
    $('upBody').innerHTML = upstreamCache.map((u, i) => `<tr>
      <td><code>${esc(u.id)}</code></td><td>${esc(u.name || '')}</td><td>${esc(u.type || '')}</td>
      <td><input type="checkbox" data-up-en="${i}" ${u.enabled !== false ? 'checked' : ''}></td>
      <td>${u.intervalHours || 24}</td><td>${u._source === 'data' ? '自定义' : '内置'}</td>
      <td>
        <button class="ghost" data-up-edit="${i}">编辑</button>
        <button class="ghost" data-up-test="${i}">试采</button>
        <button class="ghost" data-up-del="${i}">删除</button>
      </td></tr>`).join('')
    $('upBody').querySelectorAll('[data-up-en]').forEach(el => el.onchange = async () => {
      const u = Object.assign({}, upstreamCache[Number(el.dataset.upEn)], { enabled: el.checked })
      const rr = await api.saveUpstream(u)
      toast(rr.ok ? '已更新启停' : ('失败：' + rr.error)); loadUpstreamsView()
    })
    $('upBody').querySelectorAll('[data-up-edit]').forEach(el => el.onclick = () => editUpstream(upstreamCache[Number(el.dataset.upEdit)]))
    $('upBody').querySelectorAll('[data-up-test]').forEach(el => el.onclick = async e => {
      const btn = e.target; btn.disabled = true; btn.textContent = '试采中…'
      const rr = await api.testUpstream(upstreamCache[Number(el.dataset.upTest)])
      btn.disabled = false; btn.textContent = '试采'
      toast(rr.ok && rr.result.ok ? `试采成功，${rr.result.added} 条` : ('试采：' + (rr.result && rr.result.error || rr.error || '失败')))
    })
    $('upBody').querySelectorAll('[data-up-del]').forEach(el => el.onclick = async () => {
      const u = upstreamCache[Number(el.dataset.upDel)]
      if (!confirm('删除上游 ' + u.id + '？')) return
      const rr = await api.deleteUpstream(u.id)
      toast(rr.ok ? '已删除' : ('失败：' + rr.error)); loadUpstreamsView()
    })
  }
  function editUpstream(u) {
    u = u || { id: '', name: '', type: 'json', url: '', kind: 'bookSource', enabled: true, intervalHours: 24, headers: {}, note: '' }
    const fields = [['id','ID'],['name','名称'],['type','类型(json/jsdelivr/github-api/gitee)'],['url','URL'],['kind','种类(bookSource/rssSource/replaceRule)'],['intervalHours','间隔(小时)'],['note','备注']]
    const body = fields.map(([k,l]) => `<div class="field"><label>${l}</label><input data-uf="${k}" value="${esc(u[k] == null ? '' : u[k])}" ${k === 'id' && u.id ? 'readonly' : ''}></div>`).join('')
    const wrap = document.createElement('div')
    wrap.className = 'card'; wrap.style.cssText = 'position:fixed;top:80px;left:50%;transform:translateX(-50%);z-index:99;width:520px;background:var(--card,#fff)'
    wrap.innerHTML = '<h3>' + (u.id ? '编辑上游' : '新增上游') + '</h3>' + body + '<div style="margin-top:10px"><button id="ufSave">保存</button> <button id="ufCancel" class="ghost">取消</button></div>'
    document.body.appendChild(wrap)
    wrap.querySelector('#ufCancel').onclick = () => wrap.remove()
    wrap.querySelector('#ufSave').onclick = async () => {
      const out = Object.assign({}, u)
      wrap.querySelectorAll('[data-uf]').forEach(el => {
        const v = el.value
        out[el.dataset.uf] = el.dataset.uf === 'intervalHours' ? Number(v) : v
      })
      const rr = await api.saveUpstream(out)
      toast(rr.ok ? '已保存' : ('失败：' + rr.error)); wrap.remove(); loadUpstreamsView()
    }
  }
  $('upAdd').onclick = () => editUpstream(null)
  $('upExport').onclick = () => {
    const blob = new Blob([JSON.stringify({ upstreams: upstreamCache }, null, 2)], { type: 'application/json' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'upstreams.json'; a.click(); URL.revokeObjectURL(a.href)
  }

  // ===== 探寻 / 候选池 =====
  async function loadCandidates() {
    const r = await api.candidates()
    if (!r.ok) { toast('候选池加载失败：' + r.error); return }
    const list = r.items || []
    $('candCount').textContent = `候选 ${list.length} 条`
    $('candBody').innerHTML = list.length ? list.map((c, i) => `<tr>
      <td>${esc(c.origin || '-')}${c.tier ? ' T' + c.tier : ''}</td><td>${c.score != null ? c.score : '-'}</td>
      <td><code style="font-size:11px">${esc(c.target || c.url || '')}</code></td>
      <td style="font-size:11px">${esc(String(c.evidence || '').slice(0, 60))}</td>
      <td><button class="ghost" data-ca="${i}">通过</button> <button class="ghost" data-cr="${i}">拒绝</button></td>
    </tr>`).join('') : '<tr><td colspan="5" class="sub">候选池为空。用上方探测或 GitHub 搜索添加。</td></tr>'
    $('candBody').querySelectorAll('[data-ca]').forEach(el => el.onclick = async () => {
      const rr = await api.candApprove(list[Number(el.dataset.ca)].id)
      toast(rr.ok ? '已通过并入库' : ('失败：' + rr.error)); loadCandidates()
    })
    $('candBody').querySelectorAll('[data-cr]').forEach(el => el.onclick = async () => {
      const rr = await api.candReject(list[Number(el.dataset.cr)].id)
      toast(rr.ok ? '已拒绝' : ('失败：' + rr.error)); loadCandidates()
    })
  }
  let providerList = []
  async function loadProviders() {
    const r = await api.discoverProviders ? await api.discoverProviders() : { ok: false, error: '接口未加载' }
    if (!r.ok) { return }
    providerList = r.providers || []
    $('discProvider').innerHTML = providerList.map(p => `<option value="${esc(p.id)}">${esc(p.label)}（T${p.tier}${p.enabledByDefault ? ' 默认开' : ' 默认关'}）</option>`).join('')
    $('discTierNote').textContent = `当前探寻上限 T${r.maxTier}（设置→explore.maxTier 可调）`
  }
  $('discRun').onclick = async () => {
    const id = $('discProvider').value
    const info = providerList.find(p => p.id === id) || {}
    let opts = {}
    if (id === 'github') {
      const kw = prompt('搜索关键词（逗号分隔）', '书源 legado,booksource 阅读')
      if (kw == null) return
      opts.keywords = kw.split(/[,，]/).map(s => s.trim()).filter(Boolean)
    } else if (id === 'webdir') {
      const cfg = prompt('站点配置 JSON（listUrl/idRegex/detailTpl/pages）', '{"listUrl":"","idRegex":"","detailTpl":"","pages":1}')
      if (cfg == null) return
      try { opts = JSON.parse(cfg) } catch (e) { toast('配置不是合法 JSON'); return }
    }
    const box = $('discRunResult'); box.textContent = '采集中…'
    const r = await api.discoverRun(id, opts)
    if (!r.ok) { box.innerHTML = '<span style="color:#c66">' + esc(r.error) + '</span>'; return }
    box.innerHTML = `采集器 ${esc(r.provider)} 完成：找到 ${r.found} 条，新增 ${r.added} / 更新 ${r.updated}（候选池共 ${r.total} 条）`
    loadCandidates()
  }
  $('candRefresh').onclick = loadCandidates
  $('discProbe').onclick = async () => {
    const url = $('discUrl').value.trim()
    if (!url) { toast('请输入候选地址'); return }
    const box = $('discProbeResult'); box.textContent = '探测中…'
    const r = await api.discoverProbe(url)
    if (!r.ok) { box.textContent = '探测失败：' + r.error; return }
    const c = (r.candidates && r.candidates[0]) || {}
    box.innerHTML = `评分 <b>${c.score != null ? c.score : '-'}</b>　判定：${c.accept ? '像书源 ✓' : '不像书源 ✗'}` +
      (c.evidence ? `<br>${esc(String(c.evidence).slice(0, 200))}` : '') +
      (r.found != null ? `<br>找到 ${r.found} 条，新增 ${r.added || 0} / 更新 ${r.updated || 0}` : '')
    loadCandidates()
  }

  // ===== 设置 =====
  // 配置分组定义：路径 + 标签 + 类型（密码字段特殊处理，打码值不回写）
  const CFG_FIELDS = [
    { g: '采集', items: [
      ['collect.intervalHours', '采集间隔(小时)', 'number'], ['collect.timeoutMs', '采集超时(ms)', 'number'],
      ['collect.workers', '并发数', 'number'], ['collect.proxy', '代理地址', 'text'], ['collect.mirror', '镜像/加速通道(JSON)', 'json'],
      ['collect.githubToken', 'GitHub Token(可选)', 'password']
    ]},
    { g: '探寻', items: [
      ['explore.maxTier', '探寻上限级别(0-3)', 'number'],
      ['explore.mode', '模式(manual/semi-auto/auto)', 'text'],
      ['explore.autoDiscover', '允许GitHub自动发现', 'bool'],
      ['explore.maxCandidates', '单次候选上限', 'number']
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
    // 网络检测卡片：代理检测 / Token 验证（B/A 共用）
    $('cfgGrid').innerHTML += `<div class="card"><h3>网络检测</h3>
      <div class="field"><label>代理检测</label><button id="btnTestProxy">测试代理</button></div>
      <div id="proxyTestResult" style="font-size:12px;line-height:1.7;color:var(--muted,#888)">未检测</div>
      <div class="field" style="margin-top:10px"><label>GitHub Token 验证</label><button id="btnTestToken">验证 Token</button></div>
      <div id="tokenTestResult" style="font-size:12px;line-height:1.7;color:var(--muted,#888)">未验证</div>
      <div class="field" style="margin-top:10px"><label>备份清理</label>
        <button id="btnPreviewClean" class="ghost">预览</button> <button id="btnDoClean" class="ghost">清理旧备份</button></div>
      <div id="cleanResult" style="font-size:12px;line-height:1.7;color:var(--muted,#888)">仅保留最近 5 份 + 每天最后一份</div>
      <div class="field" style="margin-top:10px"><label>加速通道测速</label><button id="btnTestMirror" class="ghost">测速</button></div>
      <div id="mirrorTestResult" style="font-size:12px;line-height:1.7;color:var(--muted,#888)">未测速（对比直连与各通道，校验正文）</div>
    </div>`
    $('btnTestProxy').onclick = async () => {
      const proxy = $('cfgGrid').querySelector('[data-path="collect.proxy"]').value.trim()
      const box = $('proxyTestResult'); box.textContent = '检测中…'
      const r = await api.testProxy({ proxy })
      if (!r.ok) { box.textContent = '检测失败：' + r.error; return }
      const x = r.result
      box.innerHTML = `代理：<b>${x.ok ? '可用' : '不可用'}</b>　HTTP ${x.status || '-'}　耗时 ${x.ms}ms` +
        (x.exitIp ? `<br>出口 IP：${esc(x.exitIp)}${x.exitCity ? '（' + esc(x.exitCity) + '）' : ''}` : '') +
        `<br>直连对照：${x.directOk ? '可用' : '不可用'}（${x.directMs}ms）` +
        (x.error ? `<br><span style="color:#c66">${esc(x.error)}</span>` : '')
    }
    $('btnTestToken').onclick = async () => {
      const box = $('tokenTestResult'); box.textContent = '验证中…'
      const r = await api.testToken({})
      if (!r.ok) { box.textContent = '验证失败：' + r.error; return }
      const x = r.result
      box.innerHTML = x.ok
        ? `Token <b>有效</b>　限额 ${x.limit || '-'}/h　剩余 ${x.remaining != null ? x.remaining : '-'}`
        : `<span style="color:#c66">${esc(x.error || '无效')}</span>`
    }
    const doClean = async (dryRun) => {
      const box = $('cleanResult'); box.textContent = dryRun ? '预览中…' : '清理中…'
      const r = await api.cleanupData({ dryRun })
      if (!r.ok) { box.textContent = '失败：' + r.error; return }
      const rep = r.report.backups || { removed: [], kept: [] }
      const raw = r.report.raw || { removed: [], kept: 0 }
      box.innerHTML = (dryRun ? '【预览】' : '') + `旧备份：清理 ${(rep.removed || []).length} 个 / 保留 ${(rep.kept || []).length} 个；原始快照：清理 ${(raw.removed || []).length} 个 / 保留 ${raw.kept || 0} 个` +
        ((rep.removed || []).length ? '<br>备份：' + esc(rep.removed.slice(0, 3).join(', ')) + ((rep.removed.length > 3) ? ' …' : '') : '') +
        ((raw.removed || []).length ? '<br>快照：' + esc(raw.removed.slice(0, 3).join(', ')) + ((raw.removed.length > 3) ? ' …' : '') : '')
      if (!dryRun) toast('清理完成')
    }
    $('btnPreviewClean').onclick = () => doClean(true)
    $('btnDoClean').onclick = () => doClean(false)
    $('btnTestMirror').onclick = async () => {
      const box = $('mirrorTestResult'); box.textContent = '测速中…'
      let mirror
      try { mirror = JSON.parse($('cfgGrid').querySelector('[data-path="collect.mirror"]').value) } catch (e) { box.textContent = '镜像配置不是合法 JSON'; return }
      const r = await api.testMirror({ mirror })
      if (!r.ok) { box.textContent = '测速失败：' + r.error; return }
      box.innerHTML = r.results.map(x => `${esc(x.label)}：<b>${x.ok ? '可用' : '不可用'}</b>　${x.ms}ms　${x.items || 0} 条` + (x.error ? '（' + esc(x.error) + '）' : '')).join('<br>')
        + (r.fastest ? `<br>最快：<b>${esc(r.fastest)}</b>` : '')
    }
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
