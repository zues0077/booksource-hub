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
  const AUD_LABEL = { adult: '成人', female: '女频', liubei: '刘备', general: '普通' }
  const STATUS_MAP = {
    ok: ['正常', 'ok'], weak: ['迟缓', 'warn'], blocked: ['受限', 'warn'],
    pending: ['未测', 'gray'], dead: ['失效', 'fail'], invalid: ['无效', 'fail'],
    uncheckable: ['待测不出', 'gray'], unsupported: ['不支持', 'gray'],
    js_error: ['JS错误', 'fail'], needs_interaction: ['需交互', 'warn'], static_suspect: ['疑似静态', 'warn']
  }
  // 默认隐藏的失效态：与 checker.js 状态体系一致；新增状态时按需同步此处
  const INVALID_STATUSES = ['invalid', 'dead', 'blocked', 'unsupported', 'needs_interaction']
  // 第1层「可用性」主开关：四组耗散口径对齐发布逻辑（exportSources 只发 ok/weak、exportUnverified 发 needs_interaction/unsupported）
  // 可用=ok+weak；待验证=需登录/引擎未支持/JS错；不可用=未通过测活；全部=不按状态过滤。
  // pending/uncheckable/static_suspect 等未定论状态只在「全部」或第3层细分状态里出现。
  const AVAIL_GROUPS = {
    ok: { label: '可用', statuses: ['ok', 'weak'] },
    unverified: { label: '待验证', statuses: ['needs_interaction', 'unsupported', 'js_error'] },
    unusable: { label: '不可用', statuses: ['blocked', 'dead', 'invalid'] },
    all: { label: '全部', statuses: null }
  }
  // 当前勾选的可用性组对应的状态并集（all=全选三组=所有状态）
  function selectedStatuses() {
    const set = new Set()
    for (const g of src.avails) {
      if (g === 'all') { for (const k of ['ok', 'unverified', 'unusable']) for (const st of AVAIL_GROUPS[k].statuses) set.add(st) }
      else if (AVAIL_GROUPS[g] && AVAIL_GROUPS[g].statuses) for (const st of AVAIL_GROUPS[g].statuses) set.add(st)
    }
    return Array.from(set)
  }
  function statusBadge(st) {
    const [label, cls] = STATUS_MAP[st] || [st || '未知', 'gray']
    let tip = ''
    if (['blocked', 'uncheckable'].includes(st)) tip = '本机/容器测不通（代理·反爬·DNS），不代表源坏了；发布给您的订阅不含此状态。'
    else if (['needs_interaction', 'unsupported', 'js_error'].includes(st)) tip = '需交互/规则引擎判不了，未作结论；不计入停用或拉黑。'
    return `<span class="badge ${cls}"${tip ? ` title="${esc(tip)}"` : ''}>${esc(label)}</span>`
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
  const VIEWS = ['overview', 'sources', 'subscriptions', 'rules', 'tts', 'trend', 'upstreams', 'discover', 'governance', 'publish', 'settings', 'logs']
  function switchView(v) {
    if (!VIEWS.includes(v)) v = 'overview'
    document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === v))
    document.querySelectorAll('.view').forEach(s => s.classList.toggle('active', s.id === 'view-' + v))
    if (location.hash !== '#' + v) location.hash = v
    // 进入页面时加载数据
    if (v === 'overview') loadOverview()
    if (v === 'sources') loadSourcesView()
    if (v === 'subscriptions') loadSubs()
    if (v === 'rules') loadRules()
    if (v === 'tts') loadTts()
    if (v === 'trend') loadTrend()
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
      ['书源', r.sources], ['订阅源', r.subscriptions], ['规则', r.rules || 0], ['TTS', r.tts || 0],
      ['正常源', (r.byStatus && r.byStatus.ok) || 0], ['待处理', (r.byStatus && r.byStatus.pending) || 0]
    ]
    $('ovStats').innerHTML = cards.map(([l, n]) => `<div class="stat"><div class="n">${n}</div><div class="l">${l}</div></div>`).join('')
    const media = r.byMedia || {}, aud = r.byAudience || {}, tags = r.byTag || {}
    const parts = []
    parts.push('类型：' + Object.entries(media).map(([k, v]) => `${MEDIA[k] || k} ${v}`).join(' · '))
    parts.push('受众：' + Object.entries(aud).map(([k, v]) => `${({ adult: '成人', female: '女频', liubei: '刘备', general: '普通' }[k] || k)} ${v}`).join(' · '))
    const tagTop = Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ${v}`).join(' · ')
    parts.push('常见标签：' + (tagTop || '无'))
    $('ovDist').innerHTML = parts.map(p => `<div style="margin:6px 0">${esc(p)}</div>`).join('')
    // 上游健康卡片：复用 /api/upstreams 的 quality，只列客观数据 + 规则推导建议
    try {
      const ur = await api.upstreams()
      if (ur.ok) {
        const rows = (ur.upstreams || []).filter(u => u.quality && u.quality.contrib > 0).map(u => {
          const q = u.quality
          const bad = (q.invalid || 0) + (q.dead || 0)
          let advice = ''
          if (q.tested >= 50 && bad / q.tested > 0.5) advice = '<span class="badge warn">建议停用观察</span>'
          else if (q.tested === 0) advice = '<span class="badge gray">未测活</span>'
          return `<div class="facet-row" style="align-items:center">
            <div class="facet-row-name"><b>${esc(u.id)}</b> · 入池 ${q.contrib} 条 · 已测活 ${q.tested || 0} 条</div>
            <div class="facet-row-badges"><span class="badge ok" title="正常：测活通过、可直接使用">✅${q.ok || 0}</span> <span class="badge warn" title="迟缓：能访问但偏慢">⚠️${q.weak || 0}</span> <span class="badge fail" title="失效：测活未通过">❌${bad}</span> <span class="badge gray" title="其它：被拦截 / 需登录 / 引擎未支持等，不等于没测">⏳${q.other || 0}</span> ${advice}</div>
          </div>`
        })
        $('ovUpstreamHealth').innerHTML = rows.length ? rows.join('') : '暂无已入库的上游数据'
      }
    } catch (e) { $('ovUpstreamHealth').textContent = '上游健康加载失败' }
    loadProxyHealth()
    loadChangesSummary()
  }
  // 通道健康：常态一行折叠（正常），仅 cooldown 显示熔断提示；接口不通/无代理则整块隐藏
  async function loadProxyHealth() {
    const card = $('ovProxyCard'), box = $('ovProxyHealth')
    if (!card || !box) return
    try {
      const r = await api.proxyHealth()
      if (!r || r.ok === false || !r.proxies) { card.style.display = 'none'; return }
      // 优先用后端顶层 status（none/ok/cooldown），最稳，不依赖 proxies 内部字段
      if (r.status === 'none') { card.style.display = 'none'; return }
      if (r.status === 'cooldown') {
        box.innerHTML = '⚠️ 通道健康：代理处于熔断冷却，已临时走直连'
      } else {
        const pref = r.preferred || (r.channels && r.channels.preferred)
        box.innerHTML = '通道健康：正常' + (pref ? ` · 当前偏好 ${esc(pref)}` : '')
      }
      card.style.display = ''
    } catch (_) { card.style.display = 'none' }
  }
  // 本轮变化：后端只在 health 有 ok→失效时给数；采集 added/updated 明确为 null 不编造。
  // 无数据时整块隐藏（写日志即可），不弹不报。
  async function loadChangesSummary() {
    const card = $('ovChangeCard'), box = $('ovChanges')
    if (!card || !box) return
    try {
      const r = await api.changesSummary()
      if (!r || r.ok === false) { card.style.display = 'none'; return }
      const h = r.health || {}
      const c = r.collect || {}
      if (h.available !== true || !(h.okToFailed > 0)) { card.style.display = 'none'; return }
      const parts = [`正常→失效 ${Number(h.okToFailed) || 0} 条`]
      // 上次采集时间仅作辅助信息，不单独触发显示
      if (c.available && c.lastCollectAt) {
        const d = new Date(c.lastCollectAt)
        parts.push(`上次采集 ${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`)
      }
      box.innerHTML = parts.join(' · ')
      card.style.display = ''
    } catch (_) { card.style.display = 'none' }
  }
  // 统计展示适配批次4口径：新字段 fetched/added/updated/skipped.reasons/failed.reason；
  // 后端未切过来时回退旧字段，实在没有就原样 JSON，保证不白屏。
  function fmtReasons(obj, labelMap) {
    if (!obj || typeof obj !== 'object') return ''
    const parts = Object.entries(obj).filter(([, v]) => Number(v) > 0)
      .map(([k, v]) => `${labelMap[k] || k} ${v}`)
    return parts.length ? `（${parts.join(' / ')}）` : ''
  }
  const SKIP_LABEL = { duplicate: '重复', filtered: '过滤', unsupportedFormat: '格式不符', emptyUrl: '空URL', unchanged: '未变' }
  const FAIL_LABEL = { parse: '解析', network: '网络', upstream: '上游' }
  function formatCollectSummary(r) {
    const s = (r && r.summary) || r || {}
    const has = k => s[k] != null
    const num = v => (typeof v === 'number' && isFinite(v)) ? v : null
    // 新字段齐全时用新口径；否则回退旧字段
    const fetched = num(s.fetched)
    const added = num(s.added) != null ? num(s.added) : num(s.totalAdded)
    const updated = num(s.updated)
    const skippedRaw = s.skipped
    const failedRaw = s.failed
    const skippedCount = num(skippedRaw) != null ? num(skippedRaw) : (skippedRaw && num(skippedRaw.count))
    const failedCount = num(failedRaw) != null ? num(failedRaw) : (failedRaw && num(failedRaw.count))
    const reasons = (skippedRaw && typeof skippedRaw === 'object' && (skippedRaw.reasons || skippedRaw)) || s.skippedReasons || null
    const failReasons = (failedRaw && typeof failedRaw === 'object' && (failedRaw.reason || failedRaw.reasons || failedRaw)) || s.failedReasons || null
    const parts = []
    if (fetched != null) parts.push(`抓到 ${fetched} 条`)
    if (added != null) parts.push(`新入池 ${added} 条`)
    if (updated != null) parts.push(`更新 ${updated} 条`)
    if (skippedCount != null) parts.push(`跳过 ${skippedCount} 条${fmtReasons(reasons, SKIP_LABEL)}`)
    if (failedCount != null) parts.push(`失败 ${failedCount} 条${fmtReasons(failReasons, FAIL_LABEL)}`)
    if (parts.length) return parts.join('　·　')
    // 没有新字段：回退旧字段（仍能看懂就别甩 JSON）
    const legacy = []
    if (num(s.ok) != null) legacy.push(`成功 ${s.ok} 条`)
    if (num(s.total) != null) legacy.push(`共 ${s.total} 条`)
    if (num(s.new) != null) legacy.push(`新增 ${s.new} 条`)
    if (legacy.length) return legacy.join('　·　')
    return JSON.stringify(r, null, 2).slice(0, 400)
  }
  const CHECK_STATUS_LABEL = { ok: '正常', weak: '迟缓', dead: '失效', invalid: '无效', blocked: '拦截', unsupported: '未支持', needs_interaction: '需交互', uncheckable: '测不了', pending: '未测', js_error: 'JS错误', static_suspect: '疑似静态' }
  function formatCheckSummary(r) {
    const s = (r && r.summary) || r || {}
    const checked = (typeof s.checked === 'number' && isFinite(s.checked)) ? s.checked : null
    const statuses = s.statuses && typeof s.statuses === 'object' ? s.statuses : null
    if (checked != null || statuses) {
      const dist = statuses ? Object.entries(statuses).filter(([, v]) => Number(v) > 0)
        .map(([k, v]) => `${CHECK_STATUS_LABEL[k] || k} ${v}`).join(' / ') : ''
      let txt = checked != null ? `本轮测了 ${checked} 条` : '本轮测活完成'
      if (dist) txt += `；状态分布：${dist}`
      if (typeof s.changed === 'number') txt += `；状态翻转 ${s.changed} 条`
      return txt
    }
    // 回退旧字段：老 summary 直接是 {ok:n,weak:n,...}
    const dist = Object.entries(s).filter(([k, v]) => (k in CHECK_STATUS_LABEL) && typeof v === 'number')
      .map(([k, v]) => `${CHECK_STATUS_LABEL[k]} ${v}`).join(' / ')
    if (dist) return `测活完成；状态分布：${dist}`
    return JSON.stringify(r, null, 2).slice(0, 400)
  }
  async function runAction(btn, fn, label) {
    btn.disabled = true; const old = btn.textContent; btn.textContent = '处理中…'
    $('actionResult').textContent = label + ' 进行中…'
    startTaskProgress(label === '采集' ? 'collect' : 'check', () => { loadOverview() })
    try {
      const r = await fn()
      $('actionResult').textContent = r.ok ? (label === '采集' ? formatCollectSummary(r) : formatCheckSummary(r)) : ('失败：' + r.error)
      toast(r.ok ? label + '完成' : label + '失败')
    } catch (e) { $('actionResult').textContent = '异常：' + e.message }
    btn.disabled = false; btn.textContent = old
  }
  // 轻量任务进度：点采集/测活后轮询 /api/task/status，running 时显示已用秒数与 detail，空闲停止并刷新数据
  let taskTimer = null
  function startTaskProgress(kind, onDone) {
    let bar = $('taskProgress')
    if (!bar) {
      bar = document.createElement('div')
      bar.id = 'taskProgress'
      bar.style.cssText = 'position:fixed;right:18px;bottom:18px;z-index:300;max-width:360px;background:var(--panel);border:1px solid var(--brand);border-radius:9px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.25);font-size:13px;display:none'
      document.body.appendChild(bar)
    }
    const started = Date.now()
    let grace = 3 // 任务可能延迟启动：前几次看到 running=false 不急着停
    let seenRunning = false
    const tick = async () => {
      const r = await api.taskStatus()
      const t = r && r.task
      if (!t || !t.running) {
        if (seenRunning || grace-- <= 0) {
          clearInterval(taskTimer); taskTimer = null
          bar.style.display = 'none'
          if (onDone) onDone()
        }
        return
      }
      seenRunning = true
      const sec = Math.max(0, Math.floor((Date.now() - (t.startedAt || started)) / 1000))
      bar.innerHTML = `<b>${kind === 'collect' ? '正在采集' : '正在测活'}</b> · 已用 ${sec} 秒` +
        (t.detail ? `<div class="sub" style="margin-top:4px">${esc(t.detail)}</div>` : '') +
        `<button class="ghost" id="taskCancelBtn" style="margin-top:6px">取消</button>`
      bar.style.display = 'block'
      const cb = $('taskCancelBtn')
      if (cb) cb.onclick = async () => {
        const c = await api.taskCancel()
        if (c && c.ok === false) toast(c.msg || '当前任务不支持中断')
        else toast('已请求取消')
      }
    }
    clearInterval(taskTimer)
    taskTimer = setInterval(tick, 2500)
    tick() // 立即显示一次，不必等第一个 2.5s
  }
  $('btnCollect').onclick = e => runAction(e.target, () => api.collect({}), '采集')
  // 总览不再重复做测活/发布：改成跳转到对应主页，功能在书源页/发布页完整保留
  $('btnGotoSources').onclick = () => switchView('sources')
  $('btnGotoPublish').onclick = () => switchView('publish')
  // 批量测活数量：默认 200，用户可调；书源页测活使用并记住上次选择
  function getCheckLimit() {
    const el = $('checkLimitInput')
    const raw = el ? el.value : localStorage.getItem('bsh-check-limit')
    const v = Number(raw)
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 200
  }
  (function initCheckLimit() {
    const slot = $('checkLimitSlot')
    if (!slot || $('checkLimitInput')) return
    const wrap = document.createElement('span')
    wrap.style.cssText = 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap'
    wrap.innerHTML = '测活数量 <input type="number" id="checkLimitInput" min="1" step="10" value="' + esc(String(getCheckLimit())) + '" style="width:86px;background:var(--bg);color:var(--text);border:1px solid var(--border);border-radius:7px;padding:6px 8px" title="一次测活的书源条数"> <span class="sub" style="font-size:12px">数量越大耗时越长、对被采站压力越大，建议从小量开始</span>'
    slot.appendChild(wrap)
    $('checkLimitInput').addEventListener('change', () => localStorage.setItem('bsh-check-limit', String(getCheckLimit())))
  })()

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

  // 书源筛选：avails=第1层可用性多选组（默认只选 ok=只显可用）/ status=第3层细分状态
  const src = { srcOffset: 0, q: '', avails: ['ok'], status: '', contentKind: '', category: '', genre: '', surface: '', site: '', viewMode: 'table' }
  // 主开关转 excludeStatus：后端 /api/pool 的 status 只认单值，故用排除法实现「多组状态并集」。
  // 细分状态 src.status 若显式选了，则以它为准（覆盖主开关），不再叠加排除。
  function statusExclude() {
    if (src.status) return ''
    const allow = selectedStatuses()
    if (!allow.length) return '' // 未勾任何组：不过滤（显示全部，避免空白）
    const allStates = Object.keys(STATUS_MAP)
    const ex = allStates.filter(st => !allow.includes(st))
    return ex.length === allStates.length ? '' : ex.join(',') // 全选时无需排除
  }
  function filterParams() {
    const p = []
    if (src.contentKind) p.push('contentKind=' + encodeURIComponent(src.contentKind))
    if (src.category) p.push('category=' + encodeURIComponent(src.category))
    if (src.genre) p.push('genre=' + encodeURIComponent(src.genre))
    if (src.surface) p.push('surface=' + encodeURIComponent(src.surface))
    if (src.site) p.push('site=' + encodeURIComponent(src.site))
    if (src.status) p.push('status=' + encodeURIComponent(src.status))
    const ex = statusExclude()
    if (ex) p.push('excludeStatus=' + encodeURIComponent(ex))
    return p.join('&')
  }
  function loadSources() {
    const params = { kind: 'sources', limit: srcState.limit, offset: src.srcOffset }
    if (src.q) params.q = src.q
    if (src.contentKind) params.contentKind = src.contentKind
    if (src.category) params.category = src.category
    if (src.genre) params.genre = src.genre
    if (src.surface) params.surface = src.surface
    if (src.site) params.site = src.site
    if (src.status) params.status = src.status
    const ex = statusExclude()
    if (ex) params.excludeStatus = ex
    return api.pool(params).then(r => {
      if (!r.ok) { toast('书源加载失败：' + r.error); return }
      renderSourceTable(r)
    })
  }
  // 进入书源页：先填动态下拉，再按当前视图模式加载
  function loadSourcesView() {
    loadFacetOptions()
    if (src.viewMode === 'site') loadFacets(); else loadSources()
  }
  const srcState = { limit: 50 }
  function renderSourceTable(r) {
    const rows = (r.items || []).map(s => {
      const mt = s._effective || s._meta || {}
      const facets = mt.facets || {}
      // 内容形态统一走 facets 口径（与下拉一致，含视频），不再用老的 mediaType
      const media = facets.contentKind || mt.mediaType || 'text'
      const adult = mt.grade === 'adult' || facets.grade === 'adult'
      const female = mt.female === true || facets.female === true
      const catBadges = (adult ? '<span class="badge brand">成人</span> ' : '') + (female ? '<span class="badge" style="background:#d6a">女频</span> ' : '')
      const genreBadges = (facets.genre || mt.genre || []).map(g => `<span class="badge gray">${esc(g)}</span>`).join('')
      const tags = (mt.tags || []).map(t => `<span class="badge gray">${esc(t)}</span>`).join('')
      const st = (mt.health || (s._meta && s._meta.health) || {}).status || 'pending'
      const lat = ((s._meta && s._meta.health) || {}).latencyMs || 0
      const manual = mt.manual ? '<span class="badge" style="background:#6a5">已改</span>' : ''
      const leBadge = (mt.legadoError || (s._meta && s._meta.manual && s._meta.manual.legadoError)) ? '<span class="badge fail" title="手机 legado 端回传报错，已从主订阅剔除">legado报错</span>' : ''
      const appFam = facets.appFamily || ''
      const appBadge = appFam && appFam !== 'legado' ? `<span class="badge brand">${esc(FC_APP[appFam] || appFam)}</span> ` : ''
      return `<tr><td><div class="name">${esc(s.bookSourceName || '')}</div><div class="url">${esc(s.bookSourceUrl || '')}</div></td>
        <td>${appBadge}<span class="badge ${MEDIA_BADGE[media] || 'gray'}">${esc(FC_KIND[media] || MEDIA[media] || media)}</span> ${catBadges}${genreBadges}${manual}${leBadge}</td>
        <td>${tags || '<span class="sub">-</span>'}</td>
        <td>${statusBadge(st)}</td><td class="sub">${lat ? lat + 'ms' : '-'}</td><td class="sub">${esc((s._meta && s._meta.source) || '')}</td>
        <td><button class="ghost" data-src-cat="${esc(s.bookSourceUrl || '')}">改分类</button> ${govButtons('sources', s.bookSourceUrl || '', govDisabled(s, s.enabled === false || (s._meta && s._meta.manual && s._meta.manual.disabled)))}</td></tr>`
    }).join('')
    // 组合筛选无结果时给明确提示，避免误以为筛选坏了
    const isAllView = src.avails.includes('all') || src.avails.length === 3
    const emptyHint = (src.contentKind || src.category || src.genre || src.surface || src.site || src.status || src.q || !isAllView)
      ? '当前筛选组合无结果。可把「可用性」多选到全部，或放宽类型/站点等条件。'
      : '暂无数据（可先在总览点「立即采集」）。'
    $('srcBody').innerHTML = rows || `<tr><td colspan="7" class="empty">${esc(emptyHint)}</td></tr>`
    $('srcBody').querySelectorAll('[data-src-cat]').forEach(el => el.onclick = () => editSourceCategory(el.dataset.srcCat, r.items))
    bindGovButtons($('srcBody'), r.items, loadSources)
    $('srcCount').textContent = r.total === 0 ? `共 0 条，当前 0 条（该组合无结果）` : `共 ${r.total} 条，当前 ${(r.items || []).length} 条`
    const totalPages = Math.ceil(r.total / srcState.limit) || 1
    const cur = Math.floor(src.srcOffset / srcState.limit) + 1
    $('srcPager').innerHTML = `<button class="ghost" id="srcPrev" ${src.srcOffset <= 0 ? 'disabled' : ''}>上一页</button>
      <span>第 ${cur} / ${totalPages} 页</span>
      <button class="ghost" id="srcNext" ${(src.srcOffset + srcState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
    $('srcPrev').onclick = () => { src.srcOffset = Math.max(0, src.srcOffset - srcState.limit); loadSources() }
    $('srcNext').onclick = () => { src.srcOffset += srcState.limit; loadSources() }
  }

  // ---- 按作用浏览（分面）----
  const FC_KIND = { text: '文本', comic: '漫画/图片', audio: '有声', video: '视频', file: '文件', unknown: '未知' }
  const FC_SURFACE = { web: '网页', desktop: '电脑', mobile: '手机', 'app-api': 'APP接口', fusion: '融合源' }
  // 徽章用短标签；完整文案在后端 facets.APP_LABEL（发布订阅用），两者用途不同，改 APP 名时记得同步此处
  const FC_APP = { legado: '阅读', 'legado-js': '阅读JS', xiangse: '香色', qread: '轻阅读', yiciyuan: '异次元图源', ifreetime: '爱阅书香', 'legado-compatible': 'Legado兼容', other: '其它', unknown: '未知' }
  function facetBadges(f) {
    const b = []
    if (f.appFamily && f.appFamily !== 'legado') b.push(`<span class="badge brand">${esc(FC_APP[f.appFamily] || f.appFamily)}</span>`)
    b.push(`<span class="badge ${MEDIA_BADGE[f.contentKind] || 'gray'}">${esc(FC_KIND[f.contentKind] || f.contentKind)}</span>`)
    if (f.audience && f.audience !== 'general') b.push(`<span class="badge brand">${esc(AUD_LABEL[f.audience] || f.audience)}</span>`)
    for (const v of (f.surface || [])) b.push(`<span class="badge gray">${esc(FC_SURFACE[v] || v)}</span>`)
    for (const v of (f.access || [])) b.push(`<span class="badge gray">${esc(v)}</span>`)
    return b.join(' ')
  }
  // 用 summary/stats 计数动态生成下拉：count=0 的选项不显示（将来有数据自动出现）
  async function loadFacetOptions() {
    const [r, st] = await Promise.all([api.facetsSummary(), api.stats()])
    if (r.ok && r.summary) {
      const kinds = r.summary.byContentKind || {}
      const surfaces = r.summary.bySurface || {}
      const kindSel = $('fcKind'), surfSel = $('fcSurface')
      if (kindSel) {
        const opts = [['', '全部内容'], ...Object.keys(FC_KIND).filter(k => kinds[k] > 0).map(k => [k, `${FC_KIND[k]} (${kinds[k]})`])]
        kindSel.innerHTML = opts.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
        kindSel.value = src.contentKind
      }
      if (surfSel) {
        // desktop 并入 web 展示（都是普通网页抓取，desktop 仅个位数）
        const merged = Object.assign({}, surfaces)
        merged.web = (merged.web || 0) + (merged.desktop || 0)
        delete merged.desktop
        const opts = [['', '全部站点形态'], ...Object.keys(FC_SURFACE).filter(k => k !== 'desktop' && merged[k] > 0).map(k => [k, `${FC_SURFACE[k]} (${merged[k]})`])]
        surfSel.innerHTML = opts.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
        surfSel.value = src.surface
      }
    }
    // 内容分类：全部 / 成人 / 女频 / 普通（按实际计数动态生成）
    const catSel = $('fcCategory')
    if (catSel && st.ok) {
      const bc = st.byCategory || {}
      const opts = [['', '内容分类']]
      if (bc.adult > 0) opts.push(['adult', `成人 (${bc.adult})`])
      if (bc.female > 0) opts.push(['female', `女频 (${bc.female})`])
      if (bc.normal > 0) opts.push(['normal', `普通 (${bc.normal})`])
      catSel.innerHTML = opts.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
      catSel.value = src.category
    }
    // 题材标签：由 stats.byGenre 全量键生成（将来新增题材自动出现），保留计数显示
    const genreSel = $('fcGenre')
    if (genreSel && st.ok) {
      const bg = st.byGenre || {}
      const opts = [['', '全部题材'], ...Object.keys(bg).filter(g => bg[g] > 0).sort((a, b) => bg[b] - bg[a]).map(g => [g, `${g} (${bg[g]})`])]
      genreSel.innerHTML = opts.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
      genreSel.value = src.genre && bg[src.genre] > 0 ? src.genre : '' // 题材已下线时回落全部，避免选中不存在的项
      if (src.genre && bg[src.genre] <= 0) src.genre = ''
    }
    // 状态筛选：由 STATUS_MAP 生成，覆盖后端全部真实状态；有计数的显示计数
    const statusSel = $('srcStatus')
    if (statusSel) {
      const bs = (st.ok && st.byStatus) || {}
      const opts = [['', '全部状态']]
      for (const [k, v] of Object.entries(STATUS_MAP)) {
        opts.push([k, bs[k] > 0 ? `${v[0]} (${bs[k]})` : v[0]])
      }
      statusSel.innerHTML = opts.map(([k, l]) => `<option value="${k}">${esc(l)}</option>`).join('')
      statusSel.value = src.status || ''
    }
  }
  async function loadFacets() {
    const box = $('fcBody')
    if (!box) return
    box.innerHTML = '加载中…'
    // 站点视图用 contentKind 参数（后端 facets 接口认 contentKind/kind 均可）
    const params = filterParams().replace(/contentKind=/g, 'kind=')
    const r = await api.facets(params)
    if (!r.ok) { box.innerHTML = '<div class="gov-empty">加载失败：' + esc(r.error) + '</div>'; return }
    $('fcStat').textContent = `共 ${r.total} 条 / ${r.siteCount} 个站点`
    const groups = r.groups || []
    if (!groups.length) { box.innerHTML = '<div class="gov-empty">没有匹配的书源</div>'; return }
    box.innerHTML = groups.slice(0, 80).map(g => `<div class="facet-site">
      <div class="facet-site-head"><b>${esc(g.siteKey)}</b> <span class="gov-pill gray">${g.count} 条</span></div>
      ${g.items.map(it => `<div class="facet-row"><div class="facet-row-name">${esc(it.name || it.url)}</div>
        <div class="facet-row-badges">${facetBadges(it.facets)}</div>
        <div class="facet-row-url sub">${esc(it.url)}</div></div>`).join('')}
    </div>`).join('') + (groups.length > 80 ? `<div class="sub">…还有 ${groups.length - 80} 个站点</div>` : '')
  }
  // 统一筛选：改条件后重置分页，按当前视图刷新
  function applyFilter() {
    src.srcOffset = 0
    if (src.viewMode === 'site') loadFacets(); else loadSources()
  }
  if ($('fcKind')) $('fcKind').onchange = e => { src.contentKind = e.target.value; applyFilter() }
  if ($('fcCategory')) $('fcCategory').onchange = e => { src.category = e.target.value; applyFilter() }
  if ($('fcGenre')) $('fcGenre').onchange = e => { src.genre = e.target.value; applyFilter() }
  if ($('fcSurface')) $('fcSurface').onchange = e => { src.surface = e.target.value; applyFilter() }
  if ($('fcSite')) $('fcSite').oninput = e => { src.site = e.target.value.trim(); applyFilter() }
  if ($('fcApply')) $('fcApply').onclick = applyFilter
  // 第1层：可用性主开关（多选，勾选组取并集；同时管列表与订阅）
  function syncAvailButtons() {
    const three = ['ok', 'unverified', 'unusable']
    const allOn = src.avails.includes('all') || three.every(g => src.avails.includes(g))
    document.querySelectorAll('#availSwitch [data-avail]').forEach(b => {
      const g = b.dataset.avail
      b.classList.toggle('active', g === 'all' ? allOn : (src.avails.includes(g) || (allOn && g !== 'all')))
    })
  }
  document.querySelectorAll('#availSwitch [data-avail]').forEach(btn => {
    btn.onclick = () => {
      const g = btn.dataset.avail
      if (g === 'all') {
        // 点「全部」：未全选则全选三组，已全选则回到只选「可用」
        const three = ['ok', 'unverified', 'unusable']
        const allOn = src.avails.includes('all') || three.every(x => src.avails.includes(x))
        src.avails = allOn ? ['ok'] : ['all']
      } else {
        // 具体组：从 all 展开后 toggle 自身
        const three = ['ok', 'unverified', 'unusable']
        let cur = src.avails.includes('all') ? three.slice() : src.avails.slice()
        const i = cur.indexOf(g)
        if (i >= 0) cur.splice(i, 1); else cur.push(g)
        src.avails = cur
      }
      src.status = '' // 切可用性时清掉第3层细分状态，避免口径打架
      const ss = $('srcStatus'); if (ss) ss.value = ''
      syncAvailButtons()
      applyFilter()
    }
  })
  syncAvailButtons()
  // 第3层：更多筛选折叠
  if ($('fcMoreToggle')) $('fcMoreToggle').onclick = () => {
    const box = $('fcMore')
    const open = box.style.display === 'none'
    box.style.display = open ? '' : 'none'
    $('fcMoreToggle').textContent = open ? '更多筛选 ▴' : '更多筛选 ▾'
  }
  function setViewMode(mode) {
    src.viewMode = mode
    $('srcTableView').style.display = mode === 'table' ? '' : 'none'
    $('srcSiteView').style.display = mode === 'site' ? '' : 'none'
    $('srcViewTable').classList.toggle('active', mode === 'table')
    $('srcViewSite').classList.toggle('active', mode === 'site')
    if (mode === 'site') loadFacets(); else loadSources()
  }
  if ($('srcViewTable')) $('srcViewTable').onclick = () => setViewMode('table')
  if ($('srcViewSite')) $('srcViewSite').onclick = () => setViewMode('site')

  // ---- 治理操作按钮（三类通用）----
  // 初态口径与 bindGovButtons 一致：优先用后端 _effective.disabled，缺省时回退旧字段判定
  function govDisabled(x, fallback) {
    return (x._effective && x._effective.disabled != null) ? !!x._effective.disabled : !!fallback
  }
  function govButtons(kind, id, isDisabled) {
    const label = isDisabled ? '启用' : '停用'
    return `<button class="ghost" data-gov-detail="${kind}|${esc(id)}">详情</button>` +
      ` <button class="ghost" data-gov-toggle="${kind}|${esc(id)}">${label}</button>` +
      ` <button class="ghost" data-gov-note="${kind}|${esc(id)}">备注</button>`
  }
  function bindGovButtons(container, items, refresh) {
    const parse = v => { const i = v.indexOf('|'); return { kind: v.slice(0, i), id: v.slice(i + 1) } }
    const find = (kind, id) => (items || []).find(x => String(kind === 'tts'
      ? (x.key || x.url || '')
      : (x.bookSourceUrl || x.sourceUrl || x.pattern || x.url || x.key || '')) === String(id)) || {}
    const sync = async (r, okMsg) => { if (!r.ok) toast('失败：' + r.error); else { toast(okMsg || '已更新'); refresh && refresh() } }
    // 详情：打开三类共用的治理抽屉（单条治理的唯一完整入口）
    container.querySelectorAll('[data-gov-detail]').forEach(el => el.onclick = () => {
      const { kind, id } = parse(el.dataset.govDetail); openDetail(kind, id)
    })
    container.querySelectorAll('[data-gov-toggle]').forEach(el => el.onclick = async () => {
      const { kind, id } = parse(el.dataset.govToggle)
      const e = find(kind, id)._effective || {}
      const off = !e.disabled
      await sync(await api.poolMark({ kind, id, patch: { disabled: off } }), off ? '已停用' : '已启用')
    })
    container.querySelectorAll('[data-gov-note]').forEach(el => el.onclick = () => {
      const { kind, id } = parse(el.dataset.govNote)
      const e = find(kind, id)._effective || {}
      const note = prompt('备注（留空清除）：', e.note || '')
      if (note == null) return
      api.poolMark({ kind, id, patch: { note: note.slice(0, 500) } }).then(r => sync(r, '备注已保存'))
    })
  }

  // 改分类弹窗：手动覆盖 + 纠错建议（建议需人工确认才应用）
  function editSourceCategory(id, items) {
    const s = (items || []).find(x => x.bookSourceUrl === id) || {}
    const eff = s._effective || {}
    const wrap = document.createElement('div')
    wrap.className = 'card'
    wrap.style.cssText = 'position:fixed;top:80px;left:50%;transform:translateX(-50%);z-index:99;width:520px;background:var(--card,#fff)'
    const mediaOpts = [['text','文本'],['audio','有声'],['comic','漫画/图片'],['video','视频'],['file','文件']]
    const appOpts = [['','自动推断'],['legado','阅读(Legado)'],['legado-js','阅读-JS源'],['xiangse','香色闺阁'],['qread','轻阅读QRead'],['yiciyuan','异次元图源'],['ifreetime','爱阅书香'],['legado-compatible','Legado兼容'],['other','其它']]
    const catOpts = [['normal','普通'],['adult','成人'],['female','女频']]
    const genreOpts = ['腐向BL','百合GL','同志Gay','言情BG']
    const effCat = (eff.grade === 'adult' || (eff.facets && eff.facets.grade === 'adult')) ? 'adult' : (eff.female || (eff.facets && eff.facets.female)) ? 'female' : 'normal'
    const curGenres = (eff.facets && eff.facets.genre) || eff.genre || []
    const curApp = (eff.facets && eff.facets.appFamily) || ''
    wrap.innerHTML = `<h3>改分类</h3><div class="sub" style="margin-bottom:8px">${esc(s.bookSourceName || id)}</div>
      <div class="field"><label>内容形态</label><select data-cf="mediaType">${mediaOpts.map(([k,l]) => `<option value="${k}" ${((eff.facets&&eff.facets.contentKind)||eff.mediaType) === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>内容分类</label><select data-cf="cat">${catOpts.map(([k,l]) => `<option value="${k}" ${effCat === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>题材(可多选)</label><div>${genreOpts.map(g => `<label style="margin-right:10px"><input type="checkbox" data-cf-genre="${g}" ${curGenres.includes(g) ? 'checked' : ''}> ${g}</label>`).join('')}</div></div>
      <div class="field"><label>目标APP/方言</label><select data-cf="appFamily">${appOpts.map(([k,l]) => `<option value="${k}" ${curApp === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div class="field"><label>标签(逗号分隔)</label><input data-cf="tags" value="${esc((eff.tags || []).join(','))}"></div>
      <div id="catSuggest" style="font-size:12px;margin:8px 0;color:var(--muted,#888)"></div>
      <div style="margin-top:10px"><button id="catSave">保存</button>
      <button id="catAi" class="ghost">纠错建议</button>
      ${eff.manual ? '<button id="catReset" class="ghost">恢复自动</button>' : ''}
      <button id="catCancel" class="ghost">取消</button></div>`
    document.body.appendChild(wrap)
    const collect = () => {
      const cat = wrap.querySelector('[data-cf="cat"]').value
      const genre = Array.from(wrap.querySelectorAll('[data-cf-genre]:checked')).map(el => el.dataset.cfGenre)
      const o = {
        mediaType: wrap.querySelector('[data-cf="mediaType"]').value,
        tags: wrap.querySelector('[data-cf="tags"]').value,
        facets: {
          contentKind: wrap.querySelector('[data-cf="mediaType"]').value,
          grade: cat === 'adult' ? 'adult' : 'general',
          // 勾了任一题材即视为女频；与成人可重叠
          female: cat === 'female' || genre.length > 0,
          genre
        }
      }
      const appFamily = wrap.querySelector('[data-cf="appFamily"]').value
      if (appFamily) o.facets.appFamily = appFamily
      return o
    }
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
        // 建议里的 audience 映射到「内容分类」下拉（adult→成人，female→女频，其余→普通）
        const cat = (sg.audience === 'adult' || sg.audience === 'liubei') ? 'adult' : (sg.audience === 'female' ? 'female' : 'normal')
        wrap.querySelector('[data-cf="cat"]').value = cat
        if (sg.tags) wrap.querySelector('[data-cf="tags"]').value = sg.tags.join(',')
        if (Array.isArray(sg.genre) && sg.genre.length) {
          wrap.querySelectorAll('[data-cf-genre]').forEach(el => { el.checked = sg.genre.includes(el.dataset.cfGenre) })
        }
      }
    }
  }
  // 搜索框/状态筛选（防抖）
  let srcTimer = null
  $('srcSearch').oninput = e => { clearTimeout(srcTimer); srcTimer = setTimeout(() => { src.q = e.target.value.trim(); src.srcOffset = 0; loadSources() }, 300) }
  $('srcStatus').onchange = e => { src.status = e.target.value; applyFilter() }
  $('srcCheck').onclick = async e => {
    const n = getCheckLimit()
    e.target.disabled = true; toast(`开始测活 ${n} 条书源…`)
    startTaskProgress('check', () => { loadSources(); loadOverview() })
    const r = await api.check({ limit: n })
    const msg = r.ok ? formatCheckSummary(r) : ('失败：' + r.error)
    const box = $('srcCheckResult'); if (box) box.textContent = msg
    toast(msg)
    e.target.disabled = false
  }

  // ===== 订阅源 =====
  const sub = { offset: 0, q: '' }
  const subState = { limit: 50 }
  let subTimer = null
  // 订阅源：有效前置排序。后端 /api/pool 只对 sources 支持 status 过滤，subscriptions 不支持，
  // 且 limit<=500，所以一次性拉全量（带 q 时后端已过滤）→ 本地分桶排序 → 本地分页。
  // 分桶：有效(ok/weak) → 待测/测不出(pending/uncheckable/blocked/unsupported/needs_interaction/js_error/static_suspect) → 无效(invalid/dead)
  const SUB_RANK = { ok: 0, weak: 0, pending: 1, uncheckable: 1, blocked: 1, unsupported: 1, needs_interaction: 1, js_error: 1, static_suspect: 1, invalid: 2, dead: 2 }
  const subRank = s => {
    const st = ((s._meta || {}).rssHealth || {}).status || 'pending'
    return SUB_RANK[st] != null ? SUB_RANK[st] : 1 // 未知状态归中间桶
  }
  let subAllCache = null // 全量订阅源（按 q 区分：查询变化时重建）
  async function fetchAllSubs(q) {
    const out = []
    const limit = 500
    for (let offset = 0; ; offset += limit) {
      const params = { kind: 'subscriptions', limit, offset }
      if (q) params.q = q
      const r = await api.pool(params)
      if (!r.ok) throw new Error(r.error || '加载失败')
      out.push(...(r.items || []))
      if (out.length >= r.total || !(r.items || []).length) break
    }
    // 稳定排序：同桶保持后端返回原顺序（现代 JS sort 稳定）
    return out.map((s, i) => ({ s, i })).sort((a, b) => subRank(a.s) - subRank(b.s) || a.i - b.i).map(x => x.s)
  }
  function loadSubs(force) {
    const render = () => {
      const all = subAllCache || []
      const start = sub.offset
      const page = all.slice(start, start + subState.limit)
      const rows = page.map(s => {
        const h = (s._meta || {}).rssHealth || {}
        return `<tr><td>${esc(s.sourceName || '')}</td><td><div class="url">${esc(s.sourceUrl || '')}</div></td>
          <td><span class="badge gray">${esc(s.sourceGroup || '-')}</span></td><td>${statusBadge(h.status || 'pending')}</td>
          <td>${govButtons('subscriptions', s.sourceUrl || '', govDisabled(s, s.enabled === false || !!(s._meta && s._meta.manual && s._meta.manual.disabled)))}</td></tr>`
      }).join('')
      $('subBody').innerHTML = rows || '<tr><td colspan="5" class="empty">暂无订阅源</td></tr>'
      bindGovButtons($('subBody'), page, () => loadSubs(true))
      $('subCount').textContent = `共 ${all.length} 条（有效在前）`
      const pages = Math.ceil(all.length / subState.limit) || 1
      $('subPager').innerHTML = `<button class="ghost" id="subPrev" ${sub.offset <= 0 ? 'disabled' : ''}>上一页</button>
        <span>第 ${Math.floor(sub.offset / subState.limit) + 1} / ${pages} 页</span>
        <button class="ghost" id="subNext" ${(sub.offset + subState.limit) >= all.length ? 'disabled' : ''}>下一页</button>`
      $('subPrev').onclick = () => { sub.offset = Math.max(0, sub.offset - subState.limit); render() }
      $('subNext').onclick = () => { sub.offset += subState.limit; render() }
    }
    if (force || !subAllCache) {
      return fetchAllSubs(sub.q).then(all => { subAllCache = all; render() })
        .catch(e => { toast('订阅源加载失败：' + (e && e.message || e)) })
    }
    render()
    return Promise.resolve()
  }
  $('subSearch').oninput = e => { clearTimeout(subTimer); subTimer = setTimeout(() => { sub.q = e.target.value.trim(); sub.offset = 0; subAllCache = null; loadSubs() }, 300) }
  $('subCheck').onclick = async e => {
    e.target.disabled = true; toast('开始测活订阅源…')
    const r = await api.checkRss({})
    if (r.skipped === 'inflight') toast('已有测活在跑，请稍后')
    else toast(r.ok ? formatCheckSummary(r) : ('失败：' + r.error))
    e.target.disabled = false; loadSubs(true)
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
          <td>${govButtons('rules', x.pattern || '', govDisabled(x, x.isEnabled === false || !!(x._meta && x._meta.manual && x._meta.manual.disabled)))}</td></tr>`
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
    toast(r.ok ? formatCheckSummary(r) : ('失败：' + r.error))
    e.target.disabled = false; loadRules()
  }

  // ===== 网络 TTS 朗读源 =====
  const tts = { offset: 0, q: '' }
  const ttsState = { limit: 50 }
  function loadTts() {
    const params = { kind: 'tts', limit: ttsState.limit, offset: tts.offset }
    if (tts.q) params.q = tts.q
    return api.pool(params).then(r => {
      if (!r.ok) { toast('TTS 加载失败：' + r.error); return }
      const rows = (r.items || []).map(x => {
        return `<tr><td>${esc(x.name || x.key || '(未命名)')}</td><td><div class="url">${esc(x.url || '')}</div></td>
          <td><span class="badge gray">${esc((x._meta && x._meta.source) || '-')}</span></td>
          <td>${govButtons('tts', x.key || x.url || '', govDisabled(x, x.enabled === false || !!(x._meta && x._meta.manual && x._meta.manual.disabled)))}</td></tr>`
      }).join('')
      $('ttsBody').innerHTML = rows || '<tr><td colspan="4" class="empty">暂无 TTS 朗读源</td></tr>'
      bindGovButtons($('ttsBody'), r.items, loadTts)
      $('ttsCount').textContent = `共 ${r.total} 条`
      const pages = Math.ceil(r.total / ttsState.limit) || 1
      $('ttsPager').innerHTML = `<button class="ghost" id="ttsPrev" ${tts.offset <= 0 ? 'disabled' : ''}>上一页</button>
        <span>第 ${Math.floor(tts.offset / ttsState.limit) + 1} / ${pages} 页</span>
        <button class="ghost" id="ttsNext" ${(tts.offset + ttsState.limit) >= r.total ? 'disabled' : ''}>下一页</button>`
      $('ttsPrev').onclick = () => { tts.offset = Math.max(0, tts.offset - ttsState.limit); loadTts() }
      $('ttsNext').onclick = () => { tts.offset += ttsState.limit; loadTts() }
    })
  }
  let ttsTimer = null
  $('ttsSearch').oninput = e => { clearTimeout(ttsTimer); ttsTimer = setTimeout(() => { tts.q = e.target.value.trim(); tts.offset = 0; loadTts() }, 300) }

  // ===== 测活趋势看板 =====
  async function loadTrend() {
    const days = $('trendDays') ? Number($('trendDays').value) || 30 : 30
    const box = $('trendBody')
    if (!box) return
    box.innerHTML = '<div class="sub">加载中…</div>'
    const r = await api.trend({ days })
    if (!r || r.ok === false) { box.innerHTML = '<div class="sub">趋势数据加载失败：' + esc((r && r.error) || '未知错误') + '</div>'; return }
    const daily = Array.isArray(r.daily) ? r.daily : []
    const summary = r.summary || {}
    if (!daily.length && !summary.total) { box.innerHTML = '<div class="sub">暂无测活数据</div>'; return }
    const byStatus = summary.byStatus || {}
    const statusHtml = Object.entries(byStatus).sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `<span class="badge ${(STATUS_MAP[k] || ['', 'gray'])[1]}">${esc((STATUS_MAP[k] || [k])[0])} ${v}</span>`).join(' ') || '<span class="sub">无</span>'
    // 摘要卡
    let html = `<div class="stats" style="margin-bottom:12px">
      <div class="stat"><div class="n">${summary.total || 0}</div><div class="l">总测活数</div></div>
      <div class="stat"><div class="n">${daily.length}</div><div class="l">统计天数</div></div>
    </div><div class="card" style="margin-bottom:12px"><h3>健康状态分布</h3><div>${statusHtml}</div></div>`
    // 每日表格 + SVG 折线
    const rows = daily.map(d => `<tr><td>${esc(d.date || '')}</td><td>${d.added || 0}</td><td>${d.lost || 0}</td></tr>`).join('')
    html += `<div class="card" style="margin-bottom:12px"><h3>每日新增 / 失效</h3>
      <table><thead><tr><th>日期</th><th>新增</th><th>失效</th></tr></thead><tbody>${rows || '<tr><td colspan="3" class="empty">无每日数据</td></tr>'}</tbody></table>
      ${svgTrend(daily)}</div>`
    // 域名耐用度 top
    const tops = Array.isArray(summary.topDomains) ? summary.topDomains : []
    html += `<div class="card"><h3>域名耐用度 Top</h3>${tops.length
      ? tops.slice(0, 15).map((d, i) => `<div class="facet-row"><div class="facet-row-name">${i + 1}. ${esc(d.domain || d.site || d.name || '-')}</div><div class="facet-row-badges"><span class="badge gray">${d.count != null ? d.count : (d.total != null ? d.total : '')}</span></div></div>`).join('')
      : '<div class="sub">无域名数据</div>'}</div>`
    box.innerHTML = html
  }
  // 零依赖 SVG 折线：新增(绿)/失效(红)
  function svgTrend(daily) {
    if (!daily.length) return ''
    const W = 640, H = 180, pad = 28
    const vals = daily.flatMap(d => [d.added || 0, d.lost || 0])
    const max = Math.max(1, ...vals)
    const x = i => pad + (daily.length === 1 ? (W - 2 * pad) / 2 : i * (W - 2 * pad) / (daily.length - 1))
    const y = v => H - pad - (v / max) * (H - 2 * pad)
    const pts = key => daily.map((d, i) => `${x(i).toFixed(1)},${y(d[key] || 0).toFixed(1)}`).join(' ')
    return `<div style="margin-top:12px;overflow:auto"><svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="max-width:100%">
      <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" stroke="var(--border)"/>
      <line x1="${pad}" y1="${pad}" x2="${pad}" y2="${H - pad}" stroke="var(--border)"/>
      <polyline fill="none" stroke="#3ba55d" stroke-width="2" points="${pts('added')}"/>
      <polyline fill="none" stroke="#c66" stroke-width="2" points="${pts('lost')}"/>
      <text x="${pad}" y="${pad - 8}" fill="var(--muted)" font-size="11">峰值 ${max}</text>
      <text x="${pad + 70}" y="${H - 8}" fill="#3ba55d" font-size="11">新增</text>
      <text x="${pad + 120}" y="${H - 8}" fill="#c66" font-size="11">失效</text>
    </svg></div>`
  }
  if ($('trendDays')) $('trendDays').onchange = loadTrend

  // ===== 治理工作台 =====
  // 治理状态标签统一由 STATUS_MAP 派生，避免两处字典漂移（旧版含幽灵状态 cooldown）
  const STATUS_LABEL = Object.fromEntries(Object.entries(STATUS_MAP).map(([k, v]) => [k, v[0]]))
  function statusPill(st) {
    st = st || 'pending'
    const cls = (STATUS_MAP[st] && STATUS_MAP[st][1]) || 'gray'
    return `<span class="gov-pill ${cls}">${esc(STATUS_LABEL[st] || st)}</span>`
  }
  function govConfirm(msg, onYes) {
    const ov = $('detailOverlay')
    $('detailBody').innerHTML = `<h3 style="margin-top:0">请确认</h3><p>${msg}</p>
      <div class="drawer-actions"><button class="ghost" id="gcCancel">取消</button><button id="gcYes">确认</button></div>`
    ov.style.display = 'flex'
    $('gcCancel').onclick = () => { ov.style.display = 'none' }
    $('gcYes').onclick = () => { ov.style.display = 'none'; onYes() }
  }

  async function loadGovernance() {
    await Promise.all([loadGovOverview(), loadWorkQueue(), loadBlacklist(), loadTrash(), loadDedupe()])
  }

  // 状态漏斗 + 旁路计数
  async function loadGovOverview() {
    const r = await api.governanceOverview()
    if (!r.ok) { $('govFunnel').textContent = '概览加载失败：' + r.error; return }
    $('govFunnel').innerHTML = `
      <div class="gov-track">
        <div class="gov-step"><span class="n">${r.pending || 0}</span><span class="l">待审核</span></div><span class="arrow">→</span>
        <div class="gov-step"><span class="n">${r.approved || 0}</span><span class="l">已放行</span></div><span class="arrow">→</span>
        <div class="gov-step"><span class="n">${r.published || 0}</span><span class="l">已发布${r.publishedUnknown ? ' <span class="gov-pill fail" title="读取发布计数失败，显示值不可信">未知</span>' : ''}</span></div>
      </div>
      <div class="gov-bypass">
        <span class="gov-pill gray">停用 ${r.disabled || 0}</span>
        <span class="gov-pill gray">黑名单 ${r.blacklisted || 0}</span>
        <span class="gov-pill gray">回收站 ${r.trashed || 0}</span>
        <span class="gov-pill gray">重复组 ${r.dedupeGroups || 0}</span>
        <span class="gov-pill ${r.failedRecent ? 'fail' : 'gray'}">近24h测活失败 ${r.failedRecent || 0}</span>
        <span class="sub">共 ${r.total || 0} 条源</span>
      </div>`
  }

  // 处置工作台：按风险排序的待办队列
  async function loadWorkQueue() {
    const filter = $('workQueueFilter').value
    const r = await api.pool({ kind: 'sources', limit: 500 })
    if (!r.ok) { $('workQueue').textContent = '加载失败：' + r.error; return }
    const now = Date.now()
    const rows = (r.items || []).map(s => {
      const e = s._effective || {}
      const h = (s._meta && s._meta.health) || {}
      const st = h.status || 'pending'
      const risks = []
      if (st === 'pending') risks.push('待审核')
      if (['dead', 'invalid'].includes(st)) risks.push('测活失败')
      if (e.resolved === false && h.dupHint) risks.push('重复待裁决')
      return { s, e, st, risks, checkedAt: h.checkedAt || h.at || 0 }
    }).filter(x => {
      // 已停用 / 已拉黑 = 已处置完毕，所有 filter 分支都不再计入待办
      if (x.e.disabled || x.s.enabled === false || x.e.blacklisted) return false
      if (filter === 'pending') return x.st === 'pending'
      if (filter === 'failed') return ['dead', 'invalid'].includes(x.st)
      if (filter === 'duplicate') return x.risks.includes('重复待裁决')
      return x.risks.length > 0 // all：有待办信号的
    })
    // 风险排序：测活失败 > 待审核 > 其它；同档按测活时间旧优先
    const rank = { dead: 0, invalid: 0, pending: 1 }
    rows.sort((a, b) => (rank[a.st] ?? 9) - (rank[b.st] ?? 9) || a.checkedAt - b.checkedAt)
    $('workQueueCount').textContent = `待处置 ${rows.length} 条`
    $('workQueue').innerHTML = rows.length ? rows.slice(0, 100).map(x => `<div class="gov-row" data-open="${esc(x.s.bookSourceUrl)}">
      <div class="gov-row-main"><b>${esc(x.s.bookSourceName || '(未命名)')}</b> ${statusPill(x.st)} ${x.risks.map(t => `<span class="gov-tag">${esc(t)}</span>`).join('')}</div>
      <div class="gov-row-sub">${esc(x.s.bookSourceUrl)}</div></div>`).join('') : '<div class="gov-empty">暂无待处置项 ✓</div>'
    $('workQueue').querySelectorAll('[data-open]').forEach(el => el.onclick = () => {
      const found = rows.find(x => x.s.bookSourceUrl === el.dataset.open)
      openDetail('sources', el.dataset.open, found && found.s)
    })
  }
  $('workQueueFilter').onchange = loadWorkQueue
  $('workQueueRefresh').onclick = () => { loadWorkQueue(); loadGovOverview() }

  // 单条详情抽屉：三类对象共用的唯一完整治理入口。可直接传 item，避免大池分页找不到。
  async function openDetail(kind, id, knownItem) {
    const ov = $('detailOverlay'); ov.style.display = 'flex'
    const box = $('detailBody'); box.innerHTML = '加载中…'
    let item = knownItem
    if (!item) {
      const r = await api.poolItem(kind, id)
      if (!r.ok) { box.innerHTML = '<div class="gov-empty">未找到该条目</div>'; return }
      item = r.item
    }
    renderDetail(kind, item)
  }
  function fmtCheckedAt(v) {
    const n = Number(v); if (!n) return '-'
    const d = new Date(n < 1e12 ? n * 1000 : n)
    return isNaN(d.getTime()) ? '-' : d.toLocaleString()
  }
  // 轻量前端脱敏：把私网/回环 IP 换成 <internal-ip>，与后端 sanitize 口径一致（零依赖）
  function maskInternalIps(s) {
    return String(s == null ? '' : s)
      .replace(/\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.0\.0\.1)\b/g, '<internal-ip>')
  }
  // 只读「最近一次测活依据」：直接消费 _meta.health / _meta.rssHealth，所有文本 esc() 转义并截断 snippet
  function healthEvidenceHtml(h) {
    if (!h || typeof h !== 'object') return '<div class="sub">暂无测活记录</div>'
    const ev = h.evidence || {}
    const safe = (v, max) => esc(maskInternalIps(String(v)).slice(0, max || 200))
    const rows = []
    if (h.checkedAt) rows.push(`测活时间：${esc(fmtCheckedAt(h.checkedAt))}`)
    if (h.latencyMs != null && h.latencyMs !== '') rows.push(`耗时：${esc(String(h.latencyMs))} ms`)
    if (h.detail) rows.push(`详情：${safe(h.detail, 200)}`)
    if (ev.failureReason) rows.push(`失败原因：${safe(ev.failureReason)}`)
    if (ev.httpStatus != null) rows.push(`HTTP 状态：${esc(String(ev.httpStatus))}`)
    if (ev.finalChannel) rows.push(`最终通道：${safe(ev.finalChannel)}`)
    if (ev.originalFailure) rows.push(`原失败原因：${safe(ev.originalFailure)}`)
    if (ev.dualChecked) rows.push(`双通道复核：是`)
    if (ev.snippet) rows.push(`响应片段：${safe(ev.snippet, 120)}`)
    if (!rows.length) return '<div class="sub">暂无测活记录</div>'
    return rows.map(r => `<div class="sub" style="margin-top:4px">${r}</div>`).join('')
  }
  function renderDetail(kind, item) {
    const e = item._effective || {}
    const name = item.bookSourceName || item.sourceName || item.name || item.pattern || '(未命名)'
    const url = item.bookSourceUrl || item.sourceUrl || item.pattern || ''
    const st = (item._meta && item._meta.health && item._meta.health.status) || (item._meta && item._meta.rssHealth && item._meta.rssHealth.status) || 'pending'
    const id = url
    const h = (item._meta && (item._meta.health || item._meta.rssHealth)) || null
    $('detailBody').innerHTML = `
      <div class="drawer-head"><div><h3 style="margin:0">${esc(name)}</h3><div class="gov-row-sub">${esc(url)}</div></div><button class="ghost" id="dtClose">关闭</button></div>
      <div class="drawer-section"><h4>当前状态</h4>
        <div>${statusPill(st)}
          ${e.approved ? '<span class="gov-pill ok">已放行</span>' : ''}
          ${e.disabled ? '<span class="gov-pill gray">已停用</span>' : ''}
          ${e.blacklisted ? '<span class="gov-pill fail">已拉黑</span>' : ''}
          ${e.resolved ? '<span class="gov-pill gray">去重已裁决</span>' : ''}
          ${e.manual ? '<span class="gov-pill brand">人工分类</span>' : ''}
        </div>
        ${e.markedAt ? `<div class="sub" style="margin-top:6px">最近人工改动：${new Date(e.markedAt).toLocaleString()}</div>` : ''}
        <div class="sub" style="margin-top:4px">分类：${esc(e.mediaType || 'text')} / ${esc(e.audience || 'general')}${e.tags && e.tags.length ? ' · ' + esc(e.tags.join(',')) : ''}</div>
      </div>
      <div class="drawer-section"><h4>最近一次测活依据</h4>
        <div>${h && h.status ? statusPill(h.status) : ''}</div>
        ${healthEvidenceHtml(h)}
      </div>
      ${kind === 'sources' ? `<div class="drawer-section"><h4>人工分类</h4>
        <div class="field"><label>内容形态</label><select id="dtMedia">${['text','audio','comic','video','file'].map(v => `<option value="${v}" ${((e.facets && e.facets.contentKind) || e.mediaType || 'text') === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label>内容分类</label><select id="dtCat">${[['normal','普通'],['adult','成人'],['female','女频']].map(([k,l]) => `<option value="${k}" ${((e.grade === 'adult' || (e.facets && e.facets.grade === 'adult')) ? 'adult' : (e.female || (e.facets && e.facets.female)) ? 'female' : 'normal') === k ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>题材(可多选)</label><div>${['腐向BL','百合GL','同志Gay','言情BG'].map(g => `<label style="margin-right:10px"><input type="checkbox" data-dt-genre="${g}" ${(((e.facets && e.facets.genre) || e.genre || []).includes(g)) ? 'checked' : ''}> ${g}</label>`).join('')}</div></div>
        <div class="field"><label>标签（逗号分隔）</label><input id="dtTags" value="${esc((e.tags || []).join(','))}"></div>
        <div class="drawer-actions"><button class="ghost" id="dtSaveCat">保存分类</button><button class="ghost" id="dtClearCat">恢复自动分类</button><button class="ghost" id="dtSuggest">AI 建议</button></div>
        <div id="dtCatResult" class="gov-feedback"></div>
      </div>` : ''}
      <div class="drawer-section"><h4>治理标注</h4>
        <div class="field"><label>优质等级</label><select id="dtQuality">${['quality','normal','low'].map(v => `<option value="${v}" ${e.quality === v ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
        <div class="field"><label>备注</label><textarea id="dtNote" rows="2">${esc(e.note || '')}</textarea></div>
        <div class="drawer-actions"><button class="ghost" id="dtMark">保存标注</button></div>
      </div>
      <div class="drawer-section"><h4>生命周期</h4>
        <div class="drawer-actions">
          <button class="ghost" id="dtToggle">${e.disabled ? '启用' : '停用'}</button>
          ${kind === 'sources' ? `<button class="ghost" id="dtApprove">${e.approved ? '撤销放行' : '标记放行'}</button>` : ''}
          <button class="ghost" id="dtBan">${e.blacklisted ? '解除拉黑' : '单条拉黑'}</button>
          ${kind === 'sources' ? `<button class="ghost danger" id="dtPermHost">永久拉黑该域名</button><button class="ghost danger" id="dtPermUrl">永久拉黑该网址</button>` : ''}
          <button class="ghost danger" id="dtDelete">删除</button>
        </div>
        <div class="sub" style="margin-top:6px">停用/单条拉黑只影响发布，源仍在池里会被重采；删除进回收站也会被重采复活。<b>永久拉黑</b>会拦住采集与探寻入库，用于彻底清除失效源。</div>
      </div>`
    $('dtClose').onclick = () => { $('detailOverlay').style.display = 'none' }
    const refresh = () => {
      openDetail(kind, id)
      // 抽屉写操作后同步刷新背后列表（与按钮所在视图一致），不重排/不改名
      const reload = { sources: loadSources, subscriptions: loadSubs, rules: loadRules, tts: loadTts }[kind]
      if (reload) reload()
    }
    $('dtMark').onclick = async () => {
      const r = await api.poolMark({ kind, id, patch: { quality: $('dtQuality').value, note: $('dtNote').value.slice(0, 500) } })
      toast(r.ok ? '标注已保存' : ('失败：' + r.error)); if (r.ok) refresh()
    }
    $('dtToggle').onclick = async () => {
      const r = await api.poolMark({ kind, id, patch: { disabled: !e.disabled } })
      toast(r.ok ? (e.disabled ? '已启用' : '已停用') : ('失败：' + r.error)); if (r.ok) refresh()
    }
    if ($('dtApprove')) $('dtApprove').onclick = async () => {
      const r = await api.poolMark({ kind, id, patch: { approved: !e.approved } })
      toast(r.ok ? (e.approved ? '已撤销放行' : '已标记放行') : ('失败：' + r.error)); if (r.ok) refresh()
    }
    $('dtBan').onclick = async () => {
      const r = await api.poolMark({ kind, id, patch: { blacklisted: !e.blacklisted } })
      toast(r.ok ? (e.blacklisted ? '已解除拉黑' : '已单条拉黑') : ('失败：' + r.error)); if (r.ok) refresh()
    }
    const permHandler = (scope) => govConfirm(scope === 'host'
      ? '确认永久拉黑域名并移除？该域名下所有源将无法再通过采集/探寻入库（含回收站复活），可在黑名单管理里解除。'
      : '确认永久拉黑该网址并移除？该网址将无法再通过采集/探寻入库，可在黑名单管理里解除。', async () => {
        const r = await api.poolBlacklistRemove({ kind, id, scope })
        toast(r.ok ? ('已永久拉黑并移除：' + r.rule) : ('失败：' + r.error))
        if (r.ok) { $('detailOverlay').style.display = 'none'; loadTrash(); loadGovOverview() }
      })
    if ($('dtPermHost')) $('dtPermHost').onclick = () => permHandler('host')
    if ($('dtPermUrl')) $('dtPermUrl').onclick = () => permHandler('url')
    $('dtDelete').onclick = () => govConfirm('确认删除「' + esc(name) + '」？会进回收站，可恢复；但注意下一轮重采可能把它抓回来，彻底清除请用「永久拉黑」。', async () => {
      const r = await api.poolDelete({ kind, id }); toast(r.ok ? '已删除，可在回收站恢复' : ('失败：' + r.error))
      if (r.ok) { $('detailOverlay').style.display = 'none'; loadTrash(); loadGovOverview() }
    })
    if (kind === 'sources') {
      // 与「改分类」弹窗同口径：收集新分面 manual，直接传给 setCategory（bridge 会包一层 body.manual）
      const collectDetail = () => {
        const cat = $('dtCat').value
        const genre = Array.from(document.querySelectorAll('[data-dt-genre]:checked')).map(el => el.dataset.dtGenre)
        return {
          mediaType: $('dtMedia').value,
          tags: $('dtTags').value,
          facets: {
            contentKind: $('dtMedia').value,
            grade: cat === 'adult' ? 'adult' : 'general',
            female: cat === 'female' || genre.length > 0,
            genre
          }
        }
      }
      $('dtSaveCat').onclick = async () => {
        const r = await api.setCategory(id, collectDetail())
        const b = $('dtCatResult'); b.textContent = r.ok ? '已保存人工分类' : ('失败：' + r.error); if (r.ok) refresh()
      }
      $('dtClearCat').onclick = async () => {
        const r = await api.setCategory(id, { clear: true })
        const b = $('dtCatResult'); b.textContent = r.ok ? '已恢复自动分类' : ('失败：' + r.error); if (r.ok) refresh()
      }
      $('dtSuggest').onclick = async () => {
        const r = await api.suggestCategory(id)
        const b = $('dtCatResult')
        if (!r.ok) { b.textContent = '建议失败：' + r.error; return }
        const s = r.suggestion || {}
        b.innerHTML = `建议：${esc(s.mediaType || '-')} / ${esc(s.audience || '-')} / ${esc((s.tags || []).join(','))} <button class="ghost" id="dtApplySug">采用</button>`
        $('dtApplySug').onclick = async () => {
          const cat = (s.audience === 'adult' || s.audience === 'liubei') ? 'adult' : (s.audience === 'female' ? 'female' : 'normal')
          const manual = {
            mediaType: s.mediaType,
            tags: s.tags,
            facets: { contentKind: s.mediaType, grade: cat === 'adult' ? 'adult' : 'general', female: cat === 'female' }
          }
          const rr = await api.setCategory(id, manual)
          toast(rr.ok ? '已采用建议' : ('失败：' + rr.error)); if (rr.ok) refresh()
        }
      }
    }
  }
  $('detailOverlay').onclick = (ev) => { if (ev.target === $('detailOverlay')) $('detailOverlay').style.display = 'none' }

  async function loadBlacklist() {
    const r = await api.blacklist()
    if (!r.ok) { $('blList').textContent = '加载失败：' + r.error; return }
    const dom = (r.domains || []).map(x => `<span class="gov-pill gray">${esc(x)} <a href="#" data-bl-rm="domain|${esc(x)}">×</a></span>`).join(' ')
    const pat = (r.patterns || []).map(x => `<span class="gov-pill gray">${esc(x)} <a href="#" data-bl-rm="pattern|${esc(x)}">×</a></span>`).join(' ')
    $('blList').innerHTML = `<div>域名：${dom || '<span class="sub">无</span>'}</div><div style="margin-top:6px">模式：${pat || '<span class="sub">无</span>'}</div>`
    $('blList').querySelectorAll('[data-bl-rm]').forEach(a => a.onclick = async e => {
      e.preventDefault(); const i = a.dataset.blRm.indexOf('|')
      await api.blacklistRemove(a.dataset.blRm.slice(0, i), a.dataset.blRm.slice(i + 1)); loadBlacklist()
    })
  }
  $('blAdd').onclick = async () => {
    const v = $('blValue').value.trim(); if (!v) { toast('请输入域名或模式'); return }
    const r = await api.blacklistAdd($('blKind').value, v)
    toast(r.ok ? '已加黑（下次采集生效）' : ('失败：' + r.error)); $('blValue').value = ''; loadBlacklist(); loadGovOverview()
  }
  $('blTest').onclick = async () => {
    const url = $('blTestUrl').value.trim(); if (!url) { toast('请输入要测试的 URL'); return }
    const r = await api.blacklistTest(url)
    $('blTestResult').textContent = !r.ok ? ('测试失败：' + r.error)
      : (r.blocked ? `命中黑名单：${esc((r.rule || {}).type)} = ${esc((r.rule || {}).value)}` : '未命中黑名单（该 URL 会正常入库）')
  }
  async function loadTrash() {
    const r = await api.poolTrash()
    if (!r.ok) { $('trashList').textContent = '加载失败：' + r.error; return }
    const items = r.items || []
    $('trashCount').textContent = `共 ${items.length} 条`
    $('trashList').innerHTML = items.length ? items.map(t => {
      const days = t.deletedAt ? Math.max(0, Math.floor((Date.now() - t.deletedAt) / 86400000)) : 0
      return `<div class="gov-row"><div class="gov-row-main"><span class="gov-pill gray">${esc(t.kind)}</span> ${esc(t.name)} <span class="sub">已存 ${days} 天</span> <button class="ghost" data-tr="${t.trashId}">恢复</button></div></div>`
    }).join('') : '<div class="gov-empty">回收站为空</div>'
    $('trashList').querySelectorAll('[data-tr]').forEach(b => b.onclick = async () => {
      const rr = await api.poolRestore(b.dataset.tr); toast(rr.ok ? (rr.restored ? '已恢复' : (rr.reason || '未重复恢复')) : ('失败：' + rr.error)); loadTrash(); loadGovOverview()
    })
  }
  $('trashRefresh').onclick = loadTrash
  // 自动去重：入口显示待清理统计 + 上次报告；预览/执行/撤销
  async function loadDedupe() {
    // 先拉 dryRun 报告看当前可清理量
    const prev = await api.dedupeAuto({ dryRun: true })
    const rep = await api.dedupeReport()
    if (!prev.ok) { $('dedupeBody').innerHTML = '<div class="gov-empty">' + esc(prev.error || '加载失败') + '</div>'; return }
    const s = prev.report.summary || {}
    const grayN = s.grayGroups || 0
    $('dedupeCount').textContent = `可安全合并 ${s.groups || 0} 组 / 清理 ${s.removable || 0} 条（URL ${s.byUrl || 0} · 规则 ${s.byFingerprint || 0}）；灰区 ${grayN} 组仅打标不删`
    let html = ''
    const last = rep.report
    if (last && last.at) {
      html += `<div class="gov-report-head">上次自动去重：${new Date(last.at).toLocaleString()} · 合并 ${(last.summary || {}).groups || 0} 组 / 删除 ${last.removedCount || 0} 条（进回收站）</div>`
    }
    if (!s.groups && !grayN) html += '<div class="gov-empty">没有重复或灰区书源 ✓</div>'
    else {
      const sample = (prev.report.groups || []).slice(0, 8)
      if (sample.length) {
        html += '<div class="gov-sec-title">可安全合并（完全一致）</div>'
        html += sample.map(g => `<div class="gov-dedupe-group"><div class="gov-dedupe-head"><b>${esc(g.keepName || g.keep)}</b> <span class="gov-pill gray">${esc(g.reason)}</span> · ${g.remove.length} 条可合并</div>
          <div class="gov-row-sub">保留：${esc(g.keep)} · 移除 ${g.remove.length} 条</div></div>`).join('')
        if ((prev.report.groups || []).length > sample.length) html += `<div class="sub">…还有 ${(prev.report.groups || []).length - sample.length} 组</div>`
      }
      const grays = (prev.report.grayGroups || []).slice(0, 8)
      if (grays.length) {
        html += '<div class="gov-sec-title">灰区（可能有用，默认保留不删）</div>'
        html += grays.map(g => `<div class="gov-dedupe-group gray"><div class="gov-dedupe-head"><b>${esc(g.aName || g.a)}</b> ↔ <b>${esc(g.bName || g.b)}</b></div>
          <div class="gov-row-sub">${esc(g.reason)} · ${esc(g.site)}</div></div>`).join('')
        if ((prev.report.grayGroups || []).length > grays.length) html += `<div class="sub">…还有 ${(prev.report.grayGroups || []).length - grays.length} 组灰区</div>`
        html += `<div class="sub" style="margin-top:8px">灰区不会自动删除。点「预览」可逐组打标保留，方便以后区分手机版/漫画版等。</div>`
      }
    }
    $('dedupeBody').innerHTML = html
  }
  // 预览：把 dryRun 报告完整展开（点预览时渲染全部组）
  $('dedupePreview').onclick = async () => {
    const box = $('dedupeBody'); box.innerHTML = '计算中…'
    const r = await api.dedupeAuto({ dryRun: true })
    if (!r.ok) { box.innerHTML = '<div class="gov-empty">失败：' + esc(r.error) + '</div>'; return }
    const gs = r.report.groups || []
    const grays = r.report.grayGroups || []
    let html = `<div class="gov-report-head">预览：可安全合并 ${gs.length} 组、清理 ${(r.report.summary || {}).removable || 0} 条；灰区 ${grays.length} 组（未做任何改动）</div>`
    html += gs.length ? gs.map(g => `<div class="gov-dedupe-group"><div class="gov-dedupe-head"><b>${esc(g.keepName || g.keep)}</b> <span class="gov-pill gray">${esc(g.reason)}</span></div>
      <div class="gov-row-sub">保留 ${esc(g.keep)} → 移除：${g.remove.map(esc).join('、')}</div></div>`).join('') : '<div class="gov-empty">没有可安全合并的重复源</div>'
    if (grays.length) {
      html += '<div class="gov-sec-title">灰区：默认保留两条，可打标以便区分用途</div>'
      html += grays.map((g, i) => `<div class="gov-dedupe-group gray"><div class="gov-dedupe-head"><b>${esc(g.aName || g.a)}</b> ↔ <b>${esc(g.bName || g.b)}</b></div>
        <div class="gov-row-sub">${esc(g.reason)}</div>
        <button class="ghost" data-gray="${i}">打标保留</button></div>`).join('')
    }
    box.innerHTML = html
    box.querySelectorAll('[data-gray]').forEach(b => b.onclick = async () => {
      const g = grays[Number(b.dataset.gray)]
      const rr = await api.dedupeMarkGray([{ a: g.a, b: g.b, reason: g.reason }])
      toast(rr.ok ? `已打标 ${rr.marked} 条（只标记不删）` : ('失败：' + rr.error))
      b.disabled = true; b.textContent = '已打标'
    })
  }
  $('dedupeAuto').onclick = async () => {
    const r0 = await api.dedupeAuto({ dryRun: true })
    if (!r0.ok || !(r0.report.summary || {}).groups) { toast(r0.ok ? '没有可清理的重复源' : ('失败：' + r0.error)); return }
    const s = r0.report.summary
    govConfirm(`自动合并 ${s.groups} 组、删除 ${s.removable} 条内容完全重复的书源？被删项进回收站，可一键撤销。`, async () => {
      const r = await api.dedupeAuto({ dryRun: false })
      toast(r.ok ? (`完成：合并 ${(r.report.summary || {}).groups || 0} 组，删除 ${r.report.removedCount || 0} 条`) : ('失败：' + r.error))
      loadDedupe(); loadTrash(); loadGovOverview(); loadWorkQueue()
    })
  }
  $('dedupeUndo').onclick = async () => {
    const r = await api.dedupeUndo()
    toast(r.ok ? (`已撤销：恢复 ${r.restored} 条${r.missing ? '，' + r.missing + ' 条已不在回收站' : ''}`) : ('失败：' + r.error))
    if (r.ok) { loadDedupe(); loadTrash(); loadGovOverview() }
  }
  $('govApprove').onclick = async e => {
    e.target.disabled = true
    const box = $('govApproveResult'); box.textContent = '批量测活中，可能要几分钟…'
    const r = await api.approveBatch({ limit: 50 })
    e.target.disabled = false
    if (!r.ok) { box.textContent = '失败：' + r.error; return }
    box.innerHTML = `测活 ${r.checked || 0} 条，通过放行 ${r.approved || 0} 条，失败 ${r.failed || 0} 条，剩余待处理 ${r.remaining || 0} 条`
    toast('批量审核完成'); loadWorkQueue(); loadGovOverview()
  }

  // ===== 发布 / 我的订阅 =====
  // 【不再展示 ≠ 不再生成】红线：本页只是展示层收敛。后端 publisher.js 的 70 个文件照常生成、
  // /publish/* 路由一行不动、所有已发 URL 继续 200 可用——包括 sources-liubei.json（=adult）、
  // sources-app-legado.json（=sources.json）、sources-site-* / sources-genre-* / /publish/tag/* 旧链接。
  // 手机里存着这些旧链接的用户完全不受影响；"不做展示"只是不在本页罗列，绝不删产物/改路径。
  // 首屏四组：文本已并入「全部书源」（用户拍板）；按内容挑只剩漫画/有声；女频移到下方次级区。
  const SUB_GROUPS = [
    { title: '全部书源', hint: '一次导入，全库可搜（含小说文本）；大多数人选这条就够了', keys: ['sources.json'] },
    { title: '按内容挑', hint: '只想看漫画或听书？选一类；小说文本已含在「全部书源」里', keys: ['sources-comic.json', 'sources-audio.json'] },
    { title: '按人群挑', hint: '普通 / 成人；女频在下方「更多订阅」里', keys: ['__normal__', 'sources-adult.json'] },
    { title: '换对象类型', hint: '订阅源 / 替换规则 / 网络朗读，按 Legado 的对象类型导入', keys: ['rss.json', 'rules.json', 'tts.json'] }
  ]
  // 次级区：这三类确有少数用途，需明确点击才看到（不是把没用的东西折叠藏起来）。
  // 女频=少数偏好；待验子类=运维/高级用户自己验证；仅发现=只能浏览不能搜全书，必须标清楚。
  const SUB_MORE_GROUPS = [
    { title: '女频书源', hint: '女频向的少量书源，可与其它分类重叠', keys: ['sources-female.json'] },
    { title: '待测书源（需自己验证）', hint: '服务端没拿到确定结论：要登录或引擎没支持，手机 Legado 里自己试；主要给排查用', keys: ['sources-unverified.json', 'sources-needs-login.json', 'sources-unsupported.json'] },
    { title: '仅发现书源', hint: '只能浏览、不能搜全书，特殊用途，别当普通书源订', keys: ['sources-discovery.json'] }
  ]
  const SUB_LABEL = {
    'sources.json': '全部书源',
    'sources-comic.json': '漫画', 'sources-audio.json': '有声书',
    '__normal__': '普通书源', 'sources-adult.json': '成人书源',
    'rss.json': '订阅源', 'rules.json': '替换规则', 'tts.json': '网络朗读',
    'sources-female.json': '女频书源',
    'sources-unverified.json': '待测书源全批', 'sources-needs-login.json': '需登录书源', 'sources-unsupported.json': '引擎未支持书源',
    'sources-discovery.json': '仅发现书源'
  }
  let publishAccessStats = null // GET /api/stats/publish-access 结果（URL/文件名 → 次数），取不到则静默不显示
  let publishSubscribe = null // 当前 manifest.subscribe（用于「功能」角标判定）
  let publishManifest = null // 当前 manifest（用于发布状态元数据行）
  let lastPublishUrls = {} // 最近一次渲染用的 urls，供访问次数异步回填重渲染
  function subEntry(label, url, key) {
    const sec = (publishSubscribe && publishSubscribe[key] && publishSubscribe[key].section) || ''
    const badge = sec === '功能' ? ' <span class="badge brand" style="font-size:11px">功能</span>' : ''
    let hits = ''
    if (publishAccessStats) {
      const fname = (url || '').split('/').pop().split('?')[0]
      const n = publishAccessStats[url] != null ? publishAccessStats[url] : publishAccessStats[fname]
      if (n != null) hits = ` <span class="sub" style="font-size:11px">访问 ${n} 次</span>`
    }
    return `<div class="sub-entry"><div class="sub-entry-main"><b>${esc(label)}</b>${badge}${hits}<code>${esc(url)}</code></div>
      <div class="sub-entry-actions">
        <button class="ghost" data-copyurl="${esc(url)}" title="复制订阅链接">复制</button>
        <button class="ghost qr-btn" data-qrurl="${esc(url)}" data-qrlabel="${esc(label)}" title="显示二维码">二维码</button>
        <a class="ghost sub-scheme" href="yuedu://booksource/importonline?src=${encodeURIComponent(url)}" title="Legado 一键导入">一键导入</a>
      </div></div>`
  }
  function renderPublishGroups(urls, subscribe, manifest) {
    if (subscribe !== undefined) publishSubscribe = subscribe
    if (manifest !== undefined) publishManifest = manifest
    lastPublishUrls = urls || {}
    const box = $('subGroups'); if (!box) return
    const wasMoreOpen = $('subMoreBody') && $('subMoreBody').style.display !== 'none'
    const host = location.origin
    const resolve = k => {
      if (k === '__normal__') return host + '/publish/filter.json?category=normal'
      if (urls && urls[k]) return urls[k].startsWith('http') ? urls[k] : host + '/publish/' + k
      return host + '/publish/' + k
    }
    const groupHtml = (g, gi) => {
      // 次级区条目可能尚未生成（如某子类 0 条），此时 urls 为空仍给固定路径，点了会由后端路由决定；保持二维码 URL 稳定
      const entries = g.keys.map(k => subEntry(SUB_LABEL[k] || k, resolve(k), k)).join('')
      return `<div class="card sub-group${gi === 0 ? ' sub-group-primary' : ''}">
        <div class="page-head" style="margin-bottom:8px"><div><h3 style="font-size:15px;margin:0">${esc(g.title)}</h3><div class="sub">${esc(g.hint)}</div></div></div>
        ${entries}</div>`
    }
    // 发布状态元小区：常驻一行（条数 · 版本指纹前8 · 生成时间），拿不到就只显示有值的部分
    let metaHtml = ''
    const mf = publishManifest || {}
    const sf = mf.files && mf.files['sources.json'] || {}
    const metaParts = []
    if (sf.count != null) metaParts.push(`条数 ${Number(sf.count) || 0}`)
    if (sf.sha256) metaParts.push(`指纹 ${esc(String(sf.sha256).slice(0, 8))}`)
    if (mf.generated_at) metaParts.push(`生成于 ${esc(String(mf.generated_at).slice(0, 16).replace('T', ' '))}`)
    if (metaParts.length) metaHtml = `<div class="sub" style="margin-bottom:10px;font-size:11px">发布状态：${metaParts.join(' · ')}${mf.blocked ? ' · <span style="color:#c66">已拦截，保留上一版</span>' : ''}</div>`
    // 首屏四组常显
    let html = metaHtml + SUB_GROUPS.map(groupHtml).join('')
    // 次级区：默认收起，点标题才展开（明确点击，不是藏垃圾）
    html += `<div class="sub-more" id="subMoreWrap">
      <button class="sub-more-toggle" id="subMoreToggle" aria-expanded="false">更多订阅（女频 / 待测 / 仅发现） ▾</button>
      <div class="sub-more-body" id="subMoreBody" style="display:none">${SUB_MORE_GROUPS.map(groupHtml).join('')}</div>
    </div>`
    box.innerHTML = html
    const moreBtn = $('subMoreToggle'), moreBody = $('subMoreBody')
    if (moreBtn && moreBody) {
      if (wasMoreOpen) { moreBody.style.display = 'block'; moreBtn.setAttribute('aria-expanded', 'true'); moreBtn.textContent = '更多订阅（女频 / 待测 / 仅发现） ▴' }
      moreBtn.onclick = () => {
        const open = moreBody.style.display !== 'none'
        moreBody.style.display = open ? 'none' : 'block'
        moreBtn.setAttribute('aria-expanded', open ? 'false' : 'true')
        moreBtn.textContent = open ? '更多订阅（女频 / 待测 / 仅发现） ▾' : '更多订阅（女频 / 待测 / 仅发现） ▴'
      }
    }
  }
  // 访问次数：并行取一次，取到后重渲染（保留展开状态）；取不到静默不显示，不影响二维码/复制/导入
  async function loadPublishAccess() {
    try {
      const r = await api.statsPublishAccess()
      if (!r || r.ok === false || !r.stats) return
      publishAccessStats = r.stats
      renderPublishGroups(lastPublishUrls, publishSubscribe)
    } catch (_) { /* 静默 */ }
  }
  $('pubBtn').onclick = async e => {
    e.target.disabled = true
    const r = await api.publish()
    if (!r.ok) { $('pubResult').textContent = '失败：' + r.error }
    else {
      const mf = r.manifest || {}
      const cnt = mf.files && mf.files['sources.json'] && mf.files['sources.json'].count || 0
      const guard = mf.guard || {}
      if (mf.blocked === true || guard.triggered === true) {
        // 发布安全门触发：整版未发布、保留上一版，绝不能显示"发布成功"
        const reasonTxt = guard.reason === 'count_drop'
          ? `入选 ${guard.currentCount != null ? guard.currentCount : cnt} 条，低于安全线 ${guard.minAllowed != null ? guard.minAllowed : '?'} 条（上一版 ${guard.prevCount != null ? guard.prevCount : '?'} 条的 50%）`
          : (guard.reason || '入选源数异常')
        $('pubResult').innerHTML = `<span class="badge fail">⚠️ 已拦截本次发布，保留上一版</span>　${esc(reasonTxt)}。订阅链接仍指向上一版，未刷新。`
        toast('本次发布被安全门拦截，已保留上一版')
      } else {
        $('pubResult').innerHTML = `发布成功：${esc((mf.release_id) || '')}　书源 ${cnt} 条。下方订阅链接已刷新。`
        toast('发布完成')
      }
      renderPublishGroups(r.urls || {}, r.manifest && r.manifest.subscribe, r.manifest)
      loadPublishAccess()
    }
    e.target.disabled = false
  }
  // 一进页面就用固定路径渲染（未发布时也能复制链接；发布后 urls 刷新）
  renderPublishGroups({})
  loadPublishAccess()
  // 已发布元数据（公开 manifest.json）：只用于发布状态元小区，取不到不显示
  fetch(location.origin + '/publish/manifest.json').then(r => r.ok ? r.json() : null)
    .then(mf => { if (mf && mf.files) { publishManifest = mf; renderPublishGroups(lastPublishUrls, publishSubscribe, mf) } })
    .catch(() => {})

  // ===== 发布前变更预览（只读，不强制发布） =====
  const PREVIEW_KIND = { bookSource: '书源', rssSource: '订阅', replaceRule: '规则', tts: '朗读', sources: '书源', rss: '订阅', rules: '规则' }
  const PREVIEW_FIELD = { rule: '规则', rules: '规则', group: '分组', bookSourceGroup: '分组', status: '状态', health: '状态', name: '名称', bookSourceName: '名称', url: '地址', bookSourceUrl: '地址', weight: '权重', content: '正文', ruleContent: '正文', searchUrl: '搜索地址', enabled: '启用' }
  const previewItem = (it, showFields) => {
    const kind = it.kind ? `<span class="badge gray">${esc(PREVIEW_KIND[it.kind] || it.kind)}</span>` : ''
    const fields = showFields && Array.isArray(it.fields) && it.fields.length
      ? `<div class="sub" style="font-size:11px">差异字段：${it.fields.map(f => esc(PREVIEW_FIELD[f] || f)).join('、')}</div>` : ''
    return `<div style="padding:6px 0;border-bottom:1px solid var(--border)"><div style="word-break:break-all"><b>${esc(it.name || '(未命名)')}</b> ${kind}</div><div class="url" style="font-size:11px">${esc(it.url || '')}</div>${fields}</div>`
  }
  const previewGroup = (title, items, cls, showFields) => {
    const head = `<summary style="cursor:pointer;padding:6px 0;font-weight:600"><span class="badge ${cls}">${title}</span> ${items.length} 条</summary>`
    const body = items.map(it => previewItem(it, showFields)).join('') || '<div class="sub">无</div>'
    return `<details style="margin:6px 0">${head}<div style="padding-left:8px">${body}</div></details>`
  }
  async function openPublishPreview() {
    const overlay = $('previewOverlay'), body = $('previewBody')
    if (!overlay || !body) return
    body.innerHTML = '<div class="sub">正在计算变更…</div>'
    overlay.style.display = 'flex'
    try {
      const r = await api.publishPreview()
      if (!r || r.ok === false || !r.preview) { body.innerHTML = `<div class="sub">预览失败：${esc((r && r.error) || '接口未返回预览数据')}</div>`; return }
      const added = Array.isArray(r.added) ? r.added : []
      const removed = Array.isArray(r.removed) ? r.removed : []
      const changed = Array.isArray(r.changed) ? r.changed : []
      const s = r.summary || {}
      if (!added.length && !removed.length && !changed.length) {
        body.innerHTML = '<div class="sub">本次发布无变化。</div>'
        return
      }
      body.innerHTML = `<div class="sub" style="margin-bottom:8px">相对当前已发布产物：新增 ${s.added != null ? s.added : added.length} · 删除 ${s.removed != null ? s.removed : removed.length} · 修改 ${s.changed != null ? s.changed : changed.length}。预览只读，看完自行决定是否重新发布。</div>`
        + previewGroup('新增', added, 'ok', false)
        + previewGroup('删除', removed, 'fail', false)
        + previewGroup('修改', changed, 'warn', true)
    } catch (e) { body.innerHTML = '<div class="sub">预览失败：' + esc(String(e && e.message || e)) + '</div>' }
  }
  function closePreview() { const o = $('previewOverlay'); if (o) o.style.display = 'none' }
  if ($('pubPreviewBtn')) $('pubPreviewBtn').onclick = openPublishPreview
  if ($('previewClose')) $('previewClose').onclick = closePreview
  if ($('previewOverlay')) $('previewOverlay').onclick = e => { if (e.target === $('previewOverlay')) closePreview() }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePreview() })

  // ===== legado 报错回传：贴清单 → 标注+重测 → 待删清单 =====
  async function loadLegadoErrors() {
    const box = $('legadoErrorList'); if (!box) return
    const r = await api.legadoErrors()
    if (!r.ok) { box.textContent = '待删清单加载失败：' + (r.error || ''); return }
    if (!r.total) { box.innerHTML = '<span class="sub">当前没有被 legado 报错标注的源。</span>'; return }
    box.innerHTML = `<div class="sub" style="margin-bottom:4px">已标注并已从主订阅剔除（手机端订阅更新不会删本地已有条目，请按本清单手动删除）：共 ${r.total} 条</div>` +
      `<div class="sub" style="max-height:180px;overflow:auto">` +
      r.items.map(it => `<div>${esc(it.name || '(未命名)')} <span class="sub">${esc(it.url)}</span> <span class="badge gray">${esc(it.health || '')}</span>${it.legadoError && it.legadoError.reason ? ' <span class="sub">' + esc(it.legadoError.reason) + '</span>' : ''}</div>`).join('') +
      `</div><div style="margin-top:6px"><button class="ghost" id="legadoClearAll">清空全部标注并恢复发布</button></div>`
    const btn = $('legadoClearAll')
    if (btn) btn.onclick = async () => {
      if (!confirm('清除全部 legado 报错标注并重新发布？')) return
      const cr = await api.legadoClear({ all: true })
      if (!cr.ok) { toast('清除失败：' + cr.error); return }
      toast('已清 ' + cr.cleared + ' 条并重新发布'); loadLegadoErrors()
    }
  }
  if ($('legadoReportBtn')) $('legadoReportBtn').onclick = async e => {
    const ta = $('legadoReportText'), out = $('legadoReportResult')
    const text = ta.value.trim()
    if (!text) { toast('先贴入失效清单或 JSON'); return }
    e.target.disabled = true; out.textContent = '提交中…'
    const r = await api.legadoReport({ text })
    e.target.disabled = false
    if (!r.ok) { out.textContent = '提交失败：' + (r.error || ''); return }
    out.textContent = `解析 ${r.parsed} 条 / 命中池内 ${r.matched} 条（已标注 ${r.marked} 条）` +
      (r.unmatched && r.unmatched.length ? ` / 未命中 ${r.unmatched.length} 条` : '') +
      (r.recheckQueued ? ' / 已排队强制复测并重发布' : '')
    toast(r.matched ? '已标注 ' + r.matched + ' 条并排队重测' : '未命中任何池内源')
    loadLegadoErrors()
  }
  if ($('legadoRefreshBtn')) $('legadoRefreshBtn').onclick = loadLegadoErrors
  // 从 legado-server 拉取校验：启动后台任务 + 轮询进度（不再长时间阻塞按钮）
  if ($('legadoPullBtn')) $('legadoPullBtn').onclick = async e => {
    const out = $('legadoPullResult')
    e.target.disabled = true; out.textContent = '正在启动后台拉取任务…'
    let r
    try { r = await api.legadoPull({ batchSize: 50 }) } catch (err) { e.target.disabled = false; out.textContent = '启动失败：' + err.message; return }
    if (!r || !r.ok) { e.target.disabled = false; out.textContent = '启动失败：' + ((r && r.error) || '未知错误'); return }
    out.textContent = `后台任务已启动（taskId=${r.taskId}），校验中…`
    const poll = async () => {
      let st
      try { st = await api.legadoPullStatus() } catch (err) { out.textContent = '进度查询失败：' + err.message; e.target.disabled = false; return }
      if (!st || !st.ok) { e.target.disabled = false; return }
      if (st.running) {
        out.textContent = `后台校验中：已处理 ${st.processed}/${st.total} 条（${st.batches} 批）｜失败 ${st.failed}（强 ${st.strong}/弱 ${st.weak}）→ 标注 ${st.marked}/可疑 ${st.suspect}`
        setTimeout(poll, 3000)
        return
      }
      e.target.disabled = false
      if (st.error) { out.textContent = '拉取失败：' + st.error; return }
      out.textContent = `后台校验完成：共 ${st.processed} 条｜失败 ${st.failed}（强 ${st.strong}/弱 ${st.weak}）→ 标注坏源 ${st.marked} 条、可疑 ${st.suspect} 条、忽略 ${st.ignored} 条｜批次失败 ${st.batchErrors}` +
        (st.unmatched ? `｜未在池中 ${st.unmatched} 条` : '')
      toast(st.marked ? '已标注 ' + st.marked + ' 条坏源' : '拉取完成，没有需要标注的源')
      loadLegadoErrors()
    }
    setTimeout(poll, 2000)
  }
  // 从手机 legado Web 服务主动拉校验状态（官方新版 /getBookSourceCheckStates），FAILED 直接标坏源
  if ($('legadoDevicePullBtn')) $('legadoDevicePullBtn').onclick = async e => {
    const out = $('legadoDevicePullResult')
    e.target.disabled = true; out.textContent = '正在从手机 legado 拉取校验状态…'
    try {
      const r = await api.legadoDevicePull()
      if (!r || !r.ok) { out.textContent = '拉取失败：' + ((r && r.error) || '未知错误'); return }
      const prot = r.protectedUntil ? new Date(r.protectedUntil).toLocaleDateString() : '-'
      out.textContent = `手机拉取完成：FAILED 解析 ${r.parsed} 条 → 标注坏源 ${r.marked} 条` +
        `｜PASSED 解析 ${r.passedParsed || 0} 条 → 回填 ok ${r.passed || 0} 条、撤销坏标 ${r.cleared || 0} 条、有结论未动 ${r.passedSkipped || 0} 条` +
        (r.passed ? `（保护期至 ${prot}，期内不自动重测）` : '') +
        (r.recheckQueued ? '（FAILED 已排队强制复测并重发布）' : '') +
        (r.unmatched && r.unmatched.length ? `｜未在池中 ${r.unmatched.length} 条` : '')
      toast((r.marked || r.passed) ? `标注坏源 ${r.marked} 条、回填 ok ${r.passed || 0} 条` : '拉取完成，没有需要处理的源')
      loadLegadoErrors()
    } catch (err) {
      out.textContent = '拉取失败：' + (err && err.message || err)
    } finally { e.target.disabled = false }
  }
  loadLegadoErrors()

  // ===== 二维码弹层：本地生成，零依赖、离线可用 =====
  function drawQrCanvas(canvas, url, ecc) {
    const qr = window.QrCode.encode(url, ecc || 'M')
    const n = qr.size
    const quiet = 4 // 静区，扫码识别需要
    const scale = Math.max(4, Math.floor(320 / (n + quiet * 2))) // 单模块像素，保证总宽约 320px
    const side = (n + quiet * 2) * scale
    canvas.width = side; canvas.height = side
    canvas.style.width = side + 'px'; canvas.style.height = side + 'px'
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, side, side)
    ctx.fillStyle = '#000'
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (qr.modules[y][x]) ctx.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale)
  }
  function showQr(url, label) {
    const overlay = $('qrOverlay')
    if (!overlay || !window.QrCode) { toast('二维码组件未加载'); return }
    $('qrTitle').textContent = (label || '订阅') + ' 二维码'
    $('qrUrl').textContent = url
    const host = $('qrImage')
    host.innerHTML = ''
    const canvas = document.createElement('canvas')
    host.appendChild(canvas)
    try { drawQrCanvas(canvas, url, 'M') }
    catch (e) { host.textContent = '二维码生成失败：' + (e && e.message || e) }
    overlay.style.display = 'flex'
  }
  function closeQr() { const o = $('qrOverlay'); if (o) o.style.display = 'none' }
  // 事件委托：发布结果区 + 标签订阅区的二维码按钮都走这里
  document.addEventListener('click', e => {
    const btn = e.target && e.target.closest && e.target.closest('[data-qrurl]')
    if (btn) { showQr(btn.dataset.qrurl, btn.dataset.qrlabel); return }
    const cp = e.target && e.target.closest && e.target.closest('[data-copyurl]')
    if (cp) {
      const url = cp.dataset.copyurl
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(url).then(() => toast('已复制：' + url)).catch(() => toast('复制失败，请手动复制：' + url))
      } else { toast('请手动复制：' + url) }
      return
    }
  })
  $('qrClose').onclick = closeQr
  $('qrOverlay').onclick = e => { if (e.target === $('qrOverlay')) closeQr() }

  // ===== 生成订阅链接：把书源页当前筛选条件拼成 /publish/filter.json 订阅 =====
  // 拒绝订阅：细分状态选了不可用态，或勾选集合含「不可用」组（含「全部」=含不可用组）。
  function subScopeAllowed() {
    if (src.status && ['blocked', 'dead', 'invalid'].includes(src.status)) return false
    return !selectedStatuses().some(st => ['blocked', 'dead', 'invalid'].includes(st))
  }
  function buildSubscribeUrl() {
    const p = new URLSearchParams()
    if (src.contentKind) p.set('contentKind', src.contentKind)
    if (src.category) p.set('category', src.category)
    if (src.genre) p.set('genre', src.genre)
    if (src.surface) p.set('surface', src.surface)
    if (src.site) p.set('site', src.site)
    if (src.q) p.set('q', src.q)
    // status 用白名单并集（可用+待验证），走订阅参数而非 excludeStatus；细分状态优先
    if (src.status) p.set('status', src.status)
    else {
      const allow = selectedStatuses().filter(st => !['blocked', 'dead', 'invalid'].includes(st))
      if (allow.length) p.set('status', allow.join(','))
    }
    p.set('scope', 'published') // scope 参数后端已忽略(按池当前状态现算)；真正决定能订哪些的是 status 白名单
    return window.location.origin + '/publish/filter.json?' + p.toString()
  }
  async function openSubscribeLink() {
    if (!subScopeAllowed()) { toast('不可用源不提供订阅'); return }
    const overlay = $('subLinkOverlay')
    if (!overlay) return
    const url = buildSubscribeUrl()
    $('subLinkUrl').value = url
    $('subLinkScheme').href = 'yuedu://booksource/importonline?src=' + encodeURIComponent(url)
    $('subLinkCount').textContent = '正在统计命中条数…'
    // 二维码直接画（不等统计）
    try { $('subLinkQr').innerHTML = ''; const c = document.createElement('canvas'); $('subLinkQr').appendChild(c); drawQrCanvas(c, url, 'M') }
    catch (e) { $('subLinkQr').textContent = '二维码生成失败：' + (e && e.message || e) }
    overlay.style.display = 'flex'
    // 命中条数以 filter.json 实际返回的裸数组长度为准（订阅真实条数）
    try {
      const res = await fetch(url, { headers: { 'Accept': 'application/json' } })
      const data = await res.json()
      const n = Array.isArray(data) ? data.length : 0
      $('subLinkCount').textContent = `当前条件命中 ${n} 条。`
    } catch (e) { $('subLinkCount').textContent = '命中条数统计失败：' + (e && e.message || e) }
  }
  function closeSubLink() { const o = $('subLinkOverlay'); if (o) o.style.display = 'none' }
  if ($('btnGenSubscribe')) $('btnGenSubscribe').onclick = openSubscribeLink
  if ($('subLinkClose')) $('subLinkClose').onclick = closeSubLink
  if ($('subLinkOverlay')) $('subLinkOverlay').onclick = e => { if (e.target === $('subLinkOverlay')) closeSubLink() }
  if ($('subLinkCopy')) $('subLinkCopy').onclick = async () => {
    try { await navigator.clipboard.writeText($('subLinkUrl').value); toast('订阅链接已复制') }
    catch (_) { $('subLinkUrl').select(); toast('请手动复制选中的链接') }
  }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') { closeQr(); closeSubLink() } })

  // ===== 导入（书源/订阅源/规则/上游共享弹窗；类型由后端自动识别，上游走独立分支） =====
  let importFileText = ''
  let importReload = null // 导入成功后刷新当前页列表的函数
  let importKind = '' // 当前导入弹窗的类型（sources/subscriptions/rules/upstreams）
  let lastUpstreamAdded = null // 上一次通过 URL 添加的上游配置，供弹窗内试采/采集用
  function openImport(kind) {
    importFileText = ''
    importKind = kind
    lastUpstreamAdded = null
    const isUp = kind === 'upstreams'
    $('importTitle').textContent = isUp ? '添加上游（贴地址或导入 JSON）'
      : '导入' + ({ sources: '书源', subscriptions: '订阅源', rules: '替换规则' }[kind] || '')
    $('importUrlRow').style.display = '' // 上游也显示 URL 入口
    $('importUrlRow').querySelector('.sub').textContent = isUp
      ? '方式一：贴一个书源 JSON 订阅地址，自动建一个通用 JSON 上游（内网地址会在试采时被拦截）'
      : '方式一：贴一个订阅链接，抓取其中全部条目，自动识别类型并去重入库'
    $('importUrl').value = ''
    $('importFile').value = ''
    $('importFileInfo').textContent = ''
    $('importResult').textContent = ''
    $('upUrlActions').style.display = 'none'
    $('importOverlay').style.display = 'flex'
  }
  function closeImport() { $('importOverlay').style.display = 'none' }
  function importResult(msg) { $('importResult').textContent = msg }

  // 书源/订阅/规则：贴链接或选文件，都交给 /api/import 自动识别类型、整批去重入库
  async function submitImport() {
    const url = $('importUrl').value.trim()
    const body = { kind: 'auto' }
    if (importFileText) body.text = importFileText
    else if (url) body.url = url
    else { toast('请贴链接或选择文件'); return }
    importResult('正在抓取并入库，请稍候…')
    $('importSubmit').disabled = true
    try {
      const r = await api.importData(body)
      if (!r.ok) { importResult('失败：' + (r.error || '未知错误')); toast('导入失败'); return }
      const seg = []
      seg.push(`解析 ${r.parsed} 条`)
      if (r.added || r.updated) seg.push(`书源 新增${r.added || 0}/更新${r.updated || 0}`)
      if (r.addedSubscriptions) seg.push(`订阅 新增${r.addedSubscriptions}`)
      if (r.addedRules) seg.push(`规则 新增${r.addedRules}`)
      if (r.addedTts) seg.push(`TTS 新增${r.addedTts}`)
      if (r.skipped) seg.push(`过滤无效 ${r.skipped}`)
      if (r.blocked) seg.push(`黑名单拦截 ${r.blocked}`)
      // 各类型去重跳过数（后端新字段）：只显示有值的，取不到则静默不显示
      const sd = r.skippedDuplicates
      if (sd && typeof sd === 'object') {
        const dparts = []
        if (sd.sources) dparts.push(`书源 ${sd.sources}`)
        if (sd.subscriptions) dparts.push(`订阅 ${sd.subscriptions}`)
        if (sd.rules) dparts.push(`规则 ${sd.rules}`)
        if (sd.tts) dparts.push(`TTS ${sd.tts}`)
        if (dparts.length) seg.push(`跳过重复：${dparts.join(' / ')}`)
      }
      importResult('导入完成：' + seg.join('；') + `。当前池共 ${r.total} 条。`)
      toast('导入完成')
      if (importReload) importReload()
    } catch (e) {
      importResult('失败：' + String(e && e.message || e))
      toast('导入失败')
    } finally { $('importSubmit').disabled = false }
  }

  // 上游：读本地 upstreams.json → 逐条 saveUpstream（同 id 覆盖，幂等）
  async function submitUpstreamImport() {
    if (!importFileText) { toast('请选择 upstreams.json 文件'); return }
    let arr
    try {
      const data = JSON.parse(importFileText)
      arr = Array.isArray(data) ? data : (data && Array.isArray(data.upstreams) ? data.upstreams : null)
    } catch (e) { importResult('失败：不是合法 JSON — ' + String(e.message || e)); return }
    if (!arr) { importResult('失败：JSON 里找不到 upstreams 数组'); return }
    let ok = 0, fail = 0
    importResult(`正在导入 ${arr.length} 个上游…`)
    $('importSubmit').disabled = true
    try {
      for (const u of arr) {
        if (!u || !u.id) { fail++; continue }
        try { const r = await api.saveUpstream(u); if (r.ok) ok++; else fail++ }
        catch (e) { fail++ }
      }
      importResult(`导入完成：成功 ${ok}，失败 ${fail}（同 ID 覆盖，不会重复）。`)
      toast('上游导入完成')
      loadUpstreamsView()
    } finally { $('importSubmit').disabled = false }
  }

  // 上游：贴一个书源 JSON 地址 → 包装成通用 JSON 上游保存（type=json 走后端通用抓取分支，无需探测类型）
  // 归一 URL（与后端口径一致）：protocol 小写、hostname 去 www.小写、pathname 去尾部 /、忽略 hash/search、port 保留
  function normalizeUpstreamUrl(u) {
    try {
      const x = new URL(u)
      const host = x.hostname.replace(/^www\./i, '').toLowerCase()
      const path = x.pathname.replace(/\/+$/, '')
      return `${x.protocol.toLowerCase()}//${host}${x.port ? ':' + x.port : ''}${path}`
    } catch (_) { return String(u || '').trim().toLowerCase() }
  }
  function upstreamIdFromUrl(url) {
    let host = ''
    try { host = new URL(url).hostname || '' } catch (_) { host = '' }
    const base = 'url-' + (host.replace(/^www\./, '').replace(/[^a-z0-9._-]+/gi, '-').slice(0, 40) || 'custom')
    const ids = new Set(upstreamCache.map(u => u.id))
    if (!ids.has(base)) return base
    // 重名加短后缀（时间戳后 6 位），确保不覆盖已有上游
    let id = base + '-' + String(Date.now()).slice(-6)
    while (ids.has(id)) id = base + '-' + String(Date.now() + Math.floor(Math.random() * 999)).slice(-6)
    return id
  }
  async function submitUpstreamUrl(url) {
    let host = ''
    try { host = new URL(url).hostname || '' } catch (_) { importResult('失败：地址格式不对，请填完整 URL（含 http:// 或 https://）'); return }
    // 同地址检测：归一后相等即视为已存在，不重复添加（检查放在生成 id 之前）
    const want = normalizeUpstreamUrl(url)
    const dup = (upstreamCache || []).find(u => normalizeUpstreamUrl(u.url || '') === want)
    if (dup) {
      importResult(`该地址已存在上游「${dup.id}」，未重复添加。如需修改请到列表编辑。`)
      toast('该地址已存在上游，未重复添加')
      return
    }
    const u = {
      id: upstreamIdFromUrl(url), name: host.replace(/^www\./, '') || url.slice(0, 40),
      type: 'json', url, kind: 'bookSource', enabled: true, intervalHours: 24,
      note: '由导入弹窗贴地址添加'
    }
    importResult('正在保存上游…')
    $('importSubmit').disabled = true
    try {
      const r = await api.saveUpstream(u)
      if (!r.ok) { importResult('失败：' + (r.error || '未知错误')); return }
      lastUpstreamAdded = u
      importResult(`已添加上游「${u.id}」（地址 ${host}）。可先点「试采」看抓到几条，再决定正式采集。`)
      $('upUrlActions').style.display = ''
      toast('上游已添加')
      loadUpstreamsView()
    } catch (e) { importResult('失败：' + String(e && e.message || e)) }
    finally { $('importSubmit').disabled = false }
  }

  if ($('importFile')) $('importFile').onchange = e => {
    const f = e.target.files && e.target.files[0]
    if (!f) return
    const reader = new FileReader()
    reader.onload = () => {
      importFileText = String(reader.result || '')
      $('importFileInfo').textContent = `已选 ${f.name}（${importFileText.length} 字符），点"开始导入"提交`
    }
    reader.onerror = () => { importFileText = ''; importResult('文件读取失败') }
    reader.readAsText(f)
  }
  if ($('srcImport')) $('srcImport').onclick = () => { importReload = loadSources; openImport('sources') }
  if ($('subImport')) $('subImport').onclick = () => { importReload = loadSubs; openImport('subscriptions') }
  if ($('ruleImport')) $('ruleImport').onclick = () => { importReload = loadRules; openImport('rules') }
  if ($('upImport')) $('upImport').onclick = () => openImport('upstreams')
  if ($('importSubmit')) $('importSubmit').onclick = () => {
    if (importKind === 'upstreams') {
      const url = $('importUrl').value.trim()
      if (importFileText) submitUpstreamImport()
      else if (url) submitUpstreamUrl(url)
      else toast('请贴书源 JSON 地址或选择 upstreams.json 文件')
      return
    }
    submitImport()
  }
  if ($('importClose')) $('importClose').onclick = closeImport
  if ($('importCancel')) $('importCancel').onclick = closeImport
  if ($('upUrlTest')) $('upUrlTest').onclick = async e => {
    if (!lastUpstreamAdded) return
    e.target.disabled = true; e.target.textContent = '试采中…'
    try {
      const rr = await api.testUpstream(lastUpstreamAdded)
      const res = rr.result || {}
      importResult(rr.ok && res.ok
        ? `试采成功：抓到 ${res.added || 0} 条（跳过重复 ${res.skipped || 0}）。确认没问题可点「正式采集」。`
        : ('试采失败：' + (res.error || rr.error || '未知错误')) + '（内网/本地地址会在此步被拦截）')
    } catch (err) { importResult('试采失败：' + String(err && err.message || err)) }
    finally { e.target.disabled = false; e.target.textContent = '试采（看抓到几条）' }
  }
  if ($('upUrlCollect')) $('upUrlCollect').onclick = async e => {
    if (!lastUpstreamAdded) return
    e.target.disabled = true; e.target.textContent = '采集中…'
    try {
      const rr = await api.collect({ upstreamId: lastUpstreamAdded.id })
      importResult(rr.ok ? `正式采集完成：${JSON.stringify(rr.summary || rr || {})}` : ('采集失败：' + (rr.error || '未知错误')))
      toast(rr.ok ? '采集完成' : '采集失败')
    } catch (err) { importResult('采集失败：' + String(err && err.message || err)) }
    finally { e.target.disabled = false; e.target.textContent = '正式采集' }
  }
  if ($('importOverlay')) $('importOverlay').onclick = e => { if (e.target === $('importOverlay')) closeImport() }
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeImport() })

  // ===== 上游管理 =====
  let upstreamCache = []
  async function loadUpstreamsView() {
    const r = await api.upstreams()
    if (!r.ok) { toast('上游加载失败：' + r.error); return }
    upstreamCache = r.upstreams || []
    $('upCount').textContent = `共 ${upstreamCache.length} 个上游`
    // 三段式健康徽章：把"只测了N条"摆在明面上，避免百分比掩盖样本量不足
    const qualityCell = (q) => {
      if (!q || !q.contrib) return '<span class="sub">-</span>'
      const bad = (q.invalid || 0) + (q.dead || 0)
      const html = `<span class="badge ok" title="正常：测活通过、可直接使用">✅${q.ok || 0}</span> <span class="badge warn" title="迟缓：能访问但偏慢">⚠️${q.weak || 0}</span> <span class="badge fail" title="失效：测活未通过">❌${bad}</span> <span class="badge gray" title="其它：被拦截 / 需登录 / 引擎未支持等，不等于没测">⏳${q.other || 0}</span>`
      return `<div>${html}</div><div class="sub">入池 ${q.contrib} 条 · 已测活 ${q.tested || 0} 条</div>`
    }
    const siteCell = (q) => {
      if (!q || !q.siteCount) return '<span class="sub">-</span>'
      return `<span title="${esc((q.topSites || []).join('、'))}">${q.siteCount} 站</span>`
    }
    const urlCell = (u) => {
      if (!u.url) return '<span class="sub">-</span>'
      let host = ''
      try { host = new URL(u.url).hostname } catch (_) { host = String(u.url).slice(0, 40) }
      let tip = u.url
      const eps = u.endpoints || (u.config && u.config.endpoints)
      if (Array.isArray(eps) && eps.length > 1) tip += `\n（${eps.length} 个端点）`
      return `<span style="word-break:break-all" title="${esc(tip)}">${esc(host || '-')}</span>`
    }
    $('upBody').innerHTML = upstreamCache.map((u, i) => `<tr>
      <td><code>${esc(u.id)}</code></td><td>${esc(u.name || '')}</td><td>${urlCell(u)}</td><td>${esc(u.type || '')}</td>
      <td><input type="checkbox" data-up-en="${i}" ${u.enabled !== false ? 'checked' : ''}></td>
      <td>${u.intervalHours || 24}</td><td>${(u.quality && u.quality.contrib) || 0}</td>
      <td>${qualityCell(u.quality)}</td><td>${siteCell(u.quality)}</td>
      <td>${u._source === 'data' ? '自定义' : '内置'}</td>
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
    const fields = [['id','ID'],['name','名称'],['type','类型(json/jsdelivr/github-api/gitee)'],['url','URL'],['kind','种类(bookSource/rssSource/replaceRule/tts)'],['intervalHours','间隔(小时)'],['note','备注']]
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
      ['collect.workers', '并发数', 'number'],
      ['collect.proxy', '代理地址', 'text', { act: 'proxy', label: '测试代理', hint: '未检测（经代理探真实目标并对比直连）' }],
      ['collect.mirror', '镜像/加速通道(JSON)', 'json', { act: 'mirror', label: '测速', ghost: true, hint: '未测速（对比直连与各通道，校验正文）' }],
      ['collect.ssrfGuard', '采集SSRF防护(拦截内网目标)', 'bool'],
      ['collect.ssrfAllowHosts', '内网放行白名单(JSON数组)', 'json'],
      ['collect.githubToken', 'GitHub Token(可选)', 'password', { act: 'token', label: '验证 Token', ghost: true, hint: '未验证' }]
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
    { g: '自动分批测活', items: [
      ['check.autoCheck.enabled', '启用自动分批测活', 'bool'],
      ['check.autoCheck.batchSize', '每批条数', 'number'],
      ['check.autoCheck.intervalHours', '批间隔(小时)', 'number'],
      ['check.autoCheck.okTtlDays', '正常源复检周期(天)', 'number'],
      ['check.autoCheck.weakTtlDays', '偏弱源复检周期(天)', 'number'],
      ['check.autoCheck.deadTtlDays', '失效源墓碑探测周期(天)', 'number'],
      ['check.autoCheck.invalidTtlDays', '无效源墓碑探测周期(天)', 'number'],
      ['check.autoCheck.claimCooldownHours', '领取冷却(小时,防重复)', 'number'],
      ['check.autoCheck.maxPerDomainPerBatch', '单域每批上限(条)', 'number'],
      ['check.autoCheck.maxPerDomainPerDay', '单域每日上限(条)', 'number'],
      ['check.autoCheck.pendingSteadyThreshold', '稳态阈值(未测少于此转复检优先)', 'number'],
      ['check.autoCheck.cleanPending', '清理期未测占比(0-1)', 'number', { step: '0.05' }],
      ['check.autoCheck.cleanExpired', '清理期复检占比(0-1)', 'number', { step: '0.05' }],
      ['check.autoCheck.steadyPending', '稳态期未测占比(0-1)', 'number', { step: '0.05' }],
      ['check.autoCheck.steadyExpired', '稳态期复检占比(0-1)', 'number', { step: '0.05' }]
    ]},
    { g: '订阅自动测活', items: [
      ['check.rssAuto.enabled', '定时只测到期订阅(关则全量)', 'bool'],
      ['check.rssAuto.batchSize', '每批条数', 'number'],
      ['check.rssAuto.intervalHours', '批间隔(小时,自适应开启时为基准)', 'number'],
      ['check.rssAuto.adaptive', '自适应间隔(积压缩短/空闲拉长)', 'bool'],
      ['check.rssAuto.adaptiveMinHours', '自适应最小间隔(小时)', 'number'],
      ['check.rssAuto.adaptiveMaxHours', '自适应最大间隔(小时)', 'number'],
      ['check.rssAuto.okTtlDays', '正常源复检周期(天)', 'number'],
      ['check.rssAuto.weakTtlDays', '偏弱源复检周期(天)', 'number'],
      ['check.rssAuto.deadTtlDays', '失效源墓碑探测周期(天)', 'number'],
      ['check.rssAuto.invalidTtlDays', '无效源墓碑探测周期(天)', 'number'],
      ['check.rssAuto.blockedDnsTtlDays', 'DNS失败源复检周期(天,解析层拿不到结果)', 'number'],
      ['check.rssAuto.ttlJitter', 'TTL抖动(0-1,到期日按源散开防集中)', 'number', { step: '0.1' }],
      ['check.rssAuto.claimCooldownHours', '领取冷却(小时,防重复)', 'number'],
      ['check.rssAuto.maxPerDomainPerBatch', '单域每批上限(条)', 'number'],
      ['check.rssAuto.maxPerDomainPerDay', '单域每日上限(条)', 'number'],
      ['check.rssAuto.pendingSteadyThreshold', '稳态阈值(未测少于此转复检优先)', 'number'],
      ['check.rssAuto.cleanPending', '清理期未测占比(0-1)', 'number', { step: '0.05' }],
      ['check.rssAuto.cleanExpired', '清理期复检占比(0-1)', 'number', { step: '0.05' }],
      ['check.rssAuto.steadyPending', '稳态期未测占比(0-1)', 'number', { step: '0.05' }],
      ['check.rssAuto.steadyExpired', '稳态期复检占比(0-1)', 'number', { step: '0.05' }]
    ]},
    { g: '调度', items: [
      ['scheduler.enabled', '启用定时调度', 'bool'], ['scheduler.publishIntervalHours', '发布间隔(小时)', 'number'],
      ['scheduler.checkRssIntervalHours', '订阅测活间隔(小时)', 'number']
    ]},
    { g: '推送', items: [
      ['push.mode', '推送模式(api)', 'text'], ['push.publishBaseUrl', '发布基础URL', 'text'],
      ['push.legado.baseUrl', 'Legado 服务地址', 'text'], ['push.legado.password', 'Legado 密码', 'password'],
      ['push.legado.onlyVerified', '仅推送已验证源', 'bool'],
      ['push.legado.keyword', 'Legado 校验关键词', 'text'],
      ['push.legado.deviceBaseUrl', '手机 legado 地址(http://IP:1122)', 'text'],
      ['push.legado.deviceToken', '手机 legado Token', 'password'],
      ['push.legado.passedProtectDays', 'PASSED回填保护期(天)', 'number'],
      ['push.webhook.enabled', '启用失败告警', 'bool'],
      ['push.webhook.type', '告警类型', 'select', { options: [['custom', '自定义 Webhook'], ['serverchan', 'Server 酱']] }],
      ['push.webhook.url', '告警 URL', 'text'],
      ['push.webhook.token', '告警 Token（Server酱用）', 'password', { act: 'notify', label: '测试推送', ghost: true, hint: '改完点保存再测试' }]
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
    $('cfgGrid').innerHTML = CFG_FIELDS.map(group => `<div class="card"><h3>${group.g}</h3>${group.items.map(([path, label, type, meta]) => {
      let v = getPath(cfgCache, path)
      let input
      if (type === 'bool') input = `<select data-path="${path}"><option value="true" ${v ? 'selected' : ''}>开</option><option value="false" ${!v ? 'selected' : ''}>关</option></select>`
      else if (type === 'select') input = `<select data-path="${path}">${(meta && meta.options || []).map(([val, lab]) => `<option value="${esc(val)}" ${String(v) === val ? 'selected' : ''}>${esc(lab)}</option>`).join('')}</select>`
      else if (type === 'json') input = `<textarea data-path="${path}" rows="2">${esc(JSON.stringify(v || []))}</textarea>`
      else input = `<input data-path="${path}" type="${type === 'password' ? 'text' : (type === 'number' ? 'number' : 'text')}" ${(meta && meta.step) ? 'step="' + meta.step + '"' : ''} value="${esc(v == null ? '' : v)}">`
      // 就地测试：设置项自带动作时，按钮 + 结果区紧跟输入框
      const act = meta && meta.act ? `<div class="field-act"><button type="button" class="${meta.ghost ? 'ghost' : ''}" data-act="${meta.act}">${meta.label}</button><span class="act-result" id="act-${meta.act}">${esc(meta.hint || '')}</span></div>` : ''
      return `<div class="field"><label>${label}</label>${input}${act}</div>`
    }).join('')}</div>`).join('')
    // 数据维护：备份清理（与网络检测无关，独立成组）
    $('cfgGrid').innerHTML += `<div class="card"><h3>数据维护</h3>
      <div class="field"><label>备份清理</label>
        <div class="field-act"><button type="button" class="ghost" id="btnPreviewClean">预览</button><button type="button" class="ghost" id="btnDoClean">清理旧备份</button></div>
        <span class="act-result" id="cleanResult">仅保留最近 5 份 + 每天最后一份</span></div>
      <div class="field"><label>备份管理</label>
        <div class="field-act"><button type="button" class="ghost" id="btnBackupList">刷新备份列表</button><button type="button" class="ghost" id="btnBackupExport">整包导出</button></div>
        <div id="backupList" class="sub" style="margin-top:6px">点「刷新备份列表」查看可恢复的备份</div></div>
    </div>`
    const act = (name) => $('cfgGrid').querySelector(`[data-act="${name}"]`)
    const actBox = (name) => $('act-' + name)
    act('proxy').onclick = async () => {
      const proxy = $('cfgGrid').querySelector('[data-path="collect.proxy"]').value.trim()
      const box = actBox('proxy'); box.textContent = '检测中…'
      const r = await api.testProxy({ proxy })
      if (!r.ok) { box.textContent = '检测失败：' + r.error; return }
      const x = r.result
      box.innerHTML = `代理：<b>${x.ok ? '可用' : '不可用'}</b>　HTTP ${x.status || '-'}　耗时 ${x.ms}ms` +
        (x.exitIp ? `<br>出口 IP：${esc(x.exitIp)}${x.exitCity ? '（' + esc(x.exitCity) + '）' : ''}` : '') +
        `<br>直连对照：${x.directOk ? '可用' : '不可用'}（${x.directMs}ms）` +
        (x.error ? `<br><span style="color:#c66">${esc(x.error)}</span>` : '')
    }
    act('token').onclick = async () => {
      const box = actBox('token'); box.textContent = '验证中…'
      const r = await api.testToken({})
      if (!r.ok) { box.textContent = '验证失败：' + r.error; return }
      const x = r.result
      box.innerHTML = x.ok
        ? `Token <b>有效</b>　限额 ${x.limit || '-'}/h　剩余 ${x.remaining != null ? x.remaining : '-'}`
        : `<span style="color:#c66">${esc(x.error || '无效')}</span>`
    }
    act('mirror').onclick = async () => {
      const box = actBox('mirror'); box.textContent = '测速中…'
      let mirror
      try { mirror = JSON.parse($('cfgGrid').querySelector('[data-path="collect.mirror"]').value) } catch (e) { box.textContent = '镜像配置不是合法 JSON'; return }
      const r = await api.testMirror({ mirror })
      if (!r.ok) { box.textContent = '测速失败：' + r.error; return }
      box.innerHTML = r.results.map(x => `${esc(x.label)}：<b>${x.ok ? '可用' : '不可用'}</b>　${x.ms}ms　${x.items || 0} 条` + (x.error ? '（' + esc(x.error) + '）' : '')).join('<br>')
        + (r.fastest ? `<br>最快：<b>${esc(r.fastest)}</b>` : '')
    }
    act('notify').onclick = async () => {
      const box = actBox('notify'); box.textContent = '正在测试推送…'
      // 先把当前填写的 webhook 字段保存，确保后端测的是刚改的配置（密码脱敏值跳过）
      const patch = { push: { webhook: {} } }
      const g = p => $('cfgGrid').querySelector(`[data-path="${p}"]`)
      const en = g('push.webhook.enabled'), ty = g('push.webhook.type'), ur = g('push.webhook.url'), tk = g('push.webhook.token')
      patch.push.webhook.enabled = en.value === 'true'
      patch.push.webhook.type = ty.value
      patch.push.webhook.url = ur.value.trim()
      if (tk.value && tk.value !== '********') patch.push.webhook.token = tk.value
      const s = await api.saveConfig(patch)
      if (!s.ok) { box.textContent = '保存失败：' + esc(s.error); return }
      const r = await api.notifyTest()
      box.innerHTML = r.ok ? `测试推送<b>${r.detail ? '已发送' : '完成'}</b>${r.detail ? '：' + esc(String(r.detail)) : ''}` : `<span style="color:#c66">测试失败：${esc(r.error || r.detail || '未知错误')}</span>`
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
    // 备份管理：列表 / 整包导出 / 恢复（恢复需二次确认）
    const loadBackups = async () => {
      const box = $('backupList'); box.textContent = '加载中…'
      const r = await api.backupList()
      if (!r.ok) { box.textContent = '备份列表加载失败：' + esc(r.error); return }
      const list = r.backups || []
      if (!list.length) { box.textContent = '暂无备份'; return }
      box.innerHTML = list.map(b => `<div style="margin:4px 0;padding:6px 8px;border:1px solid var(--border);border-radius:7px;display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        <span class="badge brand">${esc(b.kind || '-')}</span>
        <span>${esc(b.stamp || b.mtime || '')}</span>
        ${b.tag ? `<span class="badge gray">${esc(b.tag)}</span>` : ''}
        <span class="sub">${b.size != null ? (Number(b.size) / 1024).toFixed(1) + ' KB' : ''}</span>
        <button type="button" class="ghost" data-backup-file="${esc(b.file || '')}">恢复</button>
      </div>`).join('')
      box.querySelectorAll('[data-backup-file]').forEach(btn => btn.onclick = async () => {
        const file = btn.dataset.backupFile
        if (!file) { toast('该备份缺少文件名，无法恢复'); return }
        if (!confirm(`确定恢复备份「${file}」？\n\n这会覆盖当前书源池等数据，覆盖后不可撤销。建议先「整包导出」留底。`)) return
        btn.disabled = true; const old = btn.textContent; btn.textContent = '恢复中…'
        const rr = await api.backupRestore(file)
        btn.disabled = false; btn.textContent = old
        toast(rr.ok ? `已恢复：${rr.kind || file}` : ('恢复失败：' + (rr.error || '未知错误')))
        if (rr.ok) loadBackups()
      })
    }
    $('btnBackupList').onclick = loadBackups
    $('btnBackupExport').onclick = async () => {
      const btn = $('btnBackupExport'); btn.disabled = true; const old = btn.textContent; btn.textContent = '导出中…'
      try {
        const r = await api.backupExport()
        if (r && r.ok === false) { toast('导出失败：' + (r.error || '未知错误')); return }
        const blob = new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' })
        const a = document.createElement('a')
        a.href = URL.createObjectURL(blob)
        a.download = 'booksource-hub-backup-' + new Date().toISOString().slice(0, 10) + '.json'
        document.body.appendChild(a); a.click(); a.remove()
        setTimeout(() => URL.revokeObjectURL(a.href), 1000)
        toast('整包已导出')
      } catch (e) { toast('导出失败：' + (e && e.message || e)) }
      finally { btn.disabled = false; btn.textContent = old }
    }
    loadBackups()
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
  // 日志页「逐条测活证据」折叠区：默认收起，展开才拉接口；全只读、全 esc 转义
  ;(() => {
    const btn = $('logEvidenceToggle'), body = $('logEvidenceBody')
    if (!btn || !body) return
    let loaded = false
    btn.onclick = async () => {
      const open = body.style.display !== 'none'
      body.style.display = open ? 'none' : 'block'
      btn.setAttribute('aria-expanded', open ? 'false' : 'true')
      btn.textContent = open ? '逐条测活证据 ▾' : '逐条测活证据 ▴'
      if (open || loaded) return
      loaded = true
      body.innerHTML = '加载中…'
      try {
        const r = await api.healthEvidence()
        if (!r || r.ok === false || !Array.isArray(r.items)) { body.innerHTML = '<div class="sub">暂无证据</div>'; return }
        const byReason = (Array.isArray(r.byReason) ? r.byReason : []).filter(x => x && Number(x.count) > 0)
        const reasonHtml = byReason.length
          ? `<div class="sub" style="margin-bottom:8px">死因聚合：${byReason.map(x => `${esc(x.label || x.reason || '-')} ${Number(x.count) || 0}`).join(' · ')}</div>` : ''
        const items = r.items.slice(0, 100).map(it => {
          const head = `${esc(it.name || it.id || '(未命名)')} · <span class="badge gray">${esc(it.status || '-')}</span>`
          const bits = []
          if (it.failureReason) bits.push(`原因 ${esc(String(it.failureReason))}`)
          if (it.checkedAt) bits.push(esc(fmtCheckedAt(it.checkedAt)))
          if (it.detail) bits.push(esc(String(it.detail).slice(0, 160)))
          return `<div style="padding:6px 0;border-bottom:1px solid var(--border)"><div>${head}</div><div class="sub" style="font-size:11px">${bits.join(' · ')}</div></div>`
        }).join('')
        body.innerHTML = reasonHtml + (items || '<div class="sub">暂无证据</div>')
      } catch (_) { body.innerHTML = '<div class="sub">暂无证据</div>' }
    }
  })()

  // 首次加载当前 hash 视图的数据（前面 switchView 已处理 overview 之外；这里补一次确保 tab 渲染）
  const initial = (location.hash || '').slice(1) || 'overview'
  if (VIEWS.includes(initial)) switchView(initial)
})()
