'use strict'
/**
 * 规则求值引擎（务实子集）：JSONPath / CSS / 正则 / 混淆规则识别。
 * 目标不是 100% 复刻 legado 规则引擎，而是覆盖大多数公开书源的搜索结果提取，
 * 明确把「求值不了」标成 uncheckable，绝不把「引擎不支持」误判成「源死了」。
 *
 * legado 规则常见形态：
 *   JSON:  $.data.books / $.books[*] / data.books
 *   CSS:   .book-item@a.href / div.result a@text / a.name@text
 *   XPath: //div[@class='book']/a/@href
 *   正则:  <a href="(.*?)"> / ##regex##
 *   JS:    @js:... / <js>...</js> / {{java.xxx}}
 *   复合:  rule && rule2 || rule3，@ 分隔选择器，## 包正则
 */

// ---------- 取值表达式 ----------
/** 单个 JSONPath 片段：$.data.books / $..name / books[*] */
function jsonPath(obj, expr) {
  if (!expr) return undefined
  let s = String(expr).trim()
  // 剥离 JSONPath 前缀：先识别 $.. 深度查找，再处理 $. / $
  let deep = false
  if (s.startsWith('$..')) { deep = true; s = s.slice(3) }
  else if (s.startsWith('..')) { deep = true; s = s.slice(2) }
  else s = s.replace(/^\$\.?/, '')
  s = s.replace(/\[\*\]/g, '')
  if (!s) return obj

  if (deep) return deepFind(obj, s)

  const parts = s.split(/[.\/]/).filter(Boolean)
  let cur = obj
  for (const p of parts) {
    if (cur == null) return undefined
    // 数组索引或通配符
    if (Array.isArray(cur)) {
      cur = cur.map(x => (x && typeof x === 'object' ? x[p] : undefined)).filter(x => x !== undefined)
    } else if (typeof cur === 'object') {
      cur = cur[p]
    } else return undefined
  }
  return cur
}

function deepFind(obj, key) {
  const out = []
  function walk(o) {
    if (o == null || typeof o !== 'object') return
    if (Array.isArray(o)) { for (const x of o) walk(x); return }
    if (Object.prototype.hasOwnProperty.call(o, key)) out.push(o[key])
    for (const k of Object.keys(o)) walk(o[k])
  }
  walk(obj)
  return out.length === 1 ? out[0] : out
}

// ---------- Legado Default 规则纯正则方言（P0，零依赖） ----------
// 只在规则含明确方言标志时走新分支；旧语法逐字节走原路径，保证不回归。
// 只在规则含明确方言标志时走新分支；旧语法（.class/#id/裸tag/##regex##/JSONPath/$./@text/@href）逐字节走原路径。
// 方言标志：选择器段以 tag./class./id./text./children 开头，或 @css:，或不含这些关键字但有显式索引后缀。
// 注意：text 单独出现在末段取值（h3@text）是旧取值名，不算方言；须 text.X / text! / text[ / text: 才是方言选择器。
function isLegadoDialect(e) {
  const s = String(e || '').trim()
  if (/^##.*##$/.test(s)) return false // 纯正则 ##regex##（含数字如 ##1.2##）不是方言
  if (/^\$/.test(s)) return false // JSONPath 逐字节走原路径
  return LEGADO_DIALECT_RE.test(s)
}
const LEGADO_DIALECT_RE = /(?:^|@)(?:tag\.|class\.|id\.|text(?:\.|:|!|\[)|children\b)|@css:|\[[!\-0-9:,]+\]|(?<![A-Za-z_])(?:[.!:]-?\d+)+/

/** 极简 HTML 元素节点：{tag, attrs, text, children, parent}（零依赖，够 P0 方言用） */
function parseHtmlDom(html) {
  const s = String(html == null ? '' : html)
  const root = { tag: '#root', attrs: {}, text: '', children: [], parent: null }
  const stack = [root]
  const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr'])
  const tokenRe = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\/?([A-Za-z][\w:-]*)([^>]*)>|([^<]+)/g
  let m
  while ((m = tokenRe.exec(s)) !== null) {
    const tok = m[0]
    if (tok.startsWith('<!--') || tok.startsWith('<![CDATA[')) continue
    if (tok.startsWith('</')) {
      const name = m[1].toLowerCase()
      for (let i = stack.length - 1; i > 0; i--) {
        if (stack[i].tag === name) { stack.length = i; break }
      }
      continue
    }
    if (tok.startsWith('<')) {
      const tag = m[1].toLowerCase()
      const attrs = {}
      const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g
      let am
      while ((am = attrRe.exec(m[2] || '')) !== null) attrs[am[1].toLowerCase()] = am[2] ?? am[3] ?? am[4] ?? ''
      const node = { tag, attrs, text: '', children: [], parent: stack[stack.length - 1] }
      node.parent.children.push(node)
      if (!VOID.has(tag) && !/\/\s*$/.test(tok)) stack.push(node)
      continue
    }
    // 文本节点：挂到当前栈顶元素的 text（保留层级归属）
    const parent = stack[stack.length - 1]
    parent.text += m[3]
  }
  return root
}

function descendants(nodes) {
  const out = []
  const walk = n => { for (const c of n.children || []) { out.push(c); walk(c) } }
  for (const n of nodes) walk(n)
  return out
}
/** 匹配单段 Default 规则选择器（不含索引后缀），返回当前元素集合的后代匹配集合（对齐 JSoup getElementsBy*） */
function selectDefaultStep(nodes, sel) {
  const out = []
  const push = n => { if (n && n.tag !== '#root' && !out.includes(n)) out.push(n) }
  const selTrim = String(sel || '').trim()
  if (!selTrim || selTrim.toLowerCase() === 'children') {
    for (const n of nodes) for (const c of n.children) push(c)
    return out
  }
  const lower = selTrim.toLowerCase()
  const pool = descendants(nodes)
  if (lower.startsWith('tag.')) {
    const want = selTrim.slice(4).trim().toLowerCase()
    for (const c of pool) if (c.tag === want) push(c)
    return out
  }
  if (lower.startsWith('class.')) {
    const wants = selTrim.slice(6).trim().toLowerCase().split(/\s+/).filter(Boolean)
    for (const c of pool) {
      const cls = String(c.attrs.class || '').toLowerCase().split(/\s+/).filter(Boolean)
      if (wants.length && wants.every(w => cls.includes(w))) push(c)
    }
    return out
  }
  if (lower.startsWith('id.')) {
    const want = selTrim.slice(3).trim().toLowerCase()
    for (const c of pool) if (String(c.attrs.id || '').toLowerCase() === want) push(c)
    return out
  }
  if (lower.startsWith('text.')) {
    const want = selTrim.slice(5).trim().toLowerCase()
    for (const c of pool) if (ownText(c).toLowerCase().includes(want)) push(c)
    return out
  }
  // 未知选择器：不猜测，返回空
  return out
}

function ownText(n) {
  if (!n) return ''
  return String(n.text || '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()
}
function nodeAllText(n) {
  if (!n) return ''
  let t = ownText(n)
  for (const c of n.children) t += ' ' + nodeAllText(c)
  return t.replace(/\s+/g, ' ').trim()
}

/**
 * 解析 Legado 索引后缀：.N / !N / :n1:n2 / [i,i] / [!i,i] / [a:b:step] / [-1:0]
 * Legado 索引是「当前匹配集合上的第 n 个」，0-based，负索引倒数；越界忽略、去重保序。
 * 先剥离末尾索引后缀，再按空白拆出选择器主体（如 "tag.span.0" → 主体 "tag.span"，索引 [0]）。
 * @returns {{selectors:string[], indexes:object|null, exclude:boolean}}
 */
function parseLegadoSelector(sel) {
  let s = String(sel || '').trim()
  let indexes = null
  let exclude = false
  // 方括号索引：[!0,-1] / [-1,0] / [0:3:2]
  const br = s.match(/\[([!\-\d:,]+)\]\s*$/)
  if (br) {
    s = s.slice(0, br.index).trim()
    const body = br[1]
    exclude = body.startsWith('!')
    const inner = exclude ? body.slice(1) : body
    if (inner.includes(':')) {
      const seg = inner.split(':').map(x => x === '' ? '' : Number(x))
      const a = seg[0], b = seg[1]
      // 显式 step（可为负）；缺省传 undefined，交给 applyLegadoIndexes 按 start>end 自动判负步进
      const step = seg[2] !== undefined && seg[2] !== '' && Number.isFinite(seg[2]) && seg[2] !== 0 ? seg[2] : undefined
      return { selectors: s ? s.split(/\s+/) : [], indexes: { slice: [a, b, step] }, exclude }
    }
    indexes = inner.split(',').map(x => Number(x)).filter(Number.isFinite)
    return { selectors: s ? s.split(/\s+/) : [], indexes, exclude }
  }
  // 索引后缀（单个或多个连续）：.N / !N / .N.M / !0:2
  // 注意选择器本身含 tag./class./id./text. 这些点号后跟字母，不会被匹配
  const idxTailRe = /((?:[.!:]-?\d+)+)\s*$/
  const im = s.match(idxTailRe)
  if (im) {
    s = s.slice(0, im.index).trim()
    const tail = im[1]
    exclude = tail.startsWith('!')
    const tokens = tail.match(/[.!:]-?\d+/g) || []
    indexes = []
    for (const tk of tokens) {
      const n = Number(tk.slice(1))
      if (!indexes.includes(n)) indexes.push(n)
    }
    // .N.M 多点索引按数值升序（官方语义）；逗号形式保书写顺序（[-1,0] → [c,a]）
    const sortAsc = /^\./.test(tail) && tokens.filter(t => t.startsWith('.')).length > 1
    return { selectors: s ? s.split(/\s+/) : [], indexes, exclude, sortAsc }
  }
  return { selectors: s ? s.split(/\s+/) : [], indexes: null, exclude }
}

/** 按索引规则筛选元素集合（0-based、负索引、越界忽略、去重保序） */
function applyLegadoIndexes(nodes, spec) {
  if (!spec || spec.indexes == null) return nodes
  const len = nodes.length
  const resolve = n => n < 0 ? len + n : n
  let idxs = []
  if (spec.indexes && spec.indexes.slice && !Array.isArray(spec.indexes) && Array.isArray(spec.indexes.slice)) {
    const [a, b, explicitStep] = spec.indexes.slice
    const start = a === '' ? 0 : resolve(a)
    const end = b === '' ? len : resolve(b)
    const step = explicitStep !== undefined ? explicitStep : (start > end ? -1 : 1)
    if (step > 0) {
      const upper = Math.min(len, end)
      for (let i = Math.max(0, start); i < upper; i += step) idxs.push(i)
    } else if (step < 0) {
      // 反向：官方 [-1:0] / [2:0] 的右端 0 含索引 0（取到头），其余右端为 exclusive 下界
      const lower = b === 0 || b === '' ? 0 : Math.max(0, end + 1)
      for (let i = Math.min(len - 1, start); i >= lower; i += step) idxs.push(i)
    }
  } else {
    const rawList = spec.sortAsc ? spec.indexes.slice().sort((x, y) => x - y) : spec.indexes
    for (const raw of rawList) {
      const i = resolve(raw)
      if (i >= 0 && i < len) idxs.push(i)
    }
  }
  if (spec.exclude) {
    const drop = new Set(idxs)
    return nodes.filter((_, i) => !drop.has(i))
  }
  const out = []
  const seen = new Set()
  for (const i of idxs) { if (!seen.has(i) && nodes[i]) { seen.add(i); out.push(nodes[i]) } }
  return out
}

/** 从 HTML 片段拼回 HTML 字符串（书单行片段用） */
function nodeHtml(n) {
  if (!n) return ''
  if (n.tag === '#root') return n.children.map(nodeHtml).join('')
  const attrs = Object.entries(n.attrs || {}).map(([k, v]) => ` ${k}="${String(v).replace(/"/g, '&quot;')}"`).join('')
  if (VOID_TAGS.has(n.tag)) return `<${n.tag}${attrs}>`
  let inner = String(n.text || '')
  for (const c of n.children) inner += nodeHtml(c)
  return `<${n.tag}${attrs}>${inner}</${n.tag}>`
}
const VOID_TAGS = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr'])

/** 按 @ 切分 Default 规则（跳过 []/() 平衡组和 ##正则##），前 n-1 段作用于元素集合，最后一段取值 */
function splitLegadoSteps(expr) {
  const parts = []
  let cur = '', depth = 0, inRegex = false
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (expr.slice(i, i + 2) === '##') { inRegex = !inRegex; cur += '##'; i++; continue }
    if (!inRegex) {
      if (ch === '[' || ch === '(') depth++
      else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
      if (ch === '@' && depth === 0) { parts.push(cur); cur = ''; continue }
    }
    cur += ch
  }
  parts.push(cur)
  return parts
}

/** 尾段取值：text/textNodes/ownText/html/all/其它=属性名 */
function legadoValueFromNode(node, finalExpr) {
  const e = String(finalExpr || 'text').trim().toLowerCase()
  if (e === 'text' || e === 'textnodes' || e === 'texts') return nodeAllText(node)
  if (e === 'owntext') return ownText(node)
  if (e === 'html' || e === 'outerhtml') return nodeHtml(node)
  if (e === 'all' || e === '') return nodeHtml(node)
  return node.attrs && node.attrs[e] != null ? node.attrs[e] : ''
}

/**
 * @css: 零依赖简单 CSS 子集求值（复用 parseHtmlDom DOM 树）。
 * 支持：.class / #id / tag / tag.class / .a.b / [attr] / [attr=val]；
 *       组合器 空格后代 / > 直接子 / + 相邻兄弟 / ~ 兄弟 / , 并集；
 *       简单伪类 :first-child / :last-child / :nth-child(n) / :root。
 * 严格红线：任何超出子集（:has( / :eq( / :contains( / :not( / 解析失败等）立即返回 {__unsupported}，
 * 绝不把「看不懂」当成「没有匹配」返回 []，以免下游把源误判 empty_result/死源。
 */
const CSS_UNSUPPORTED_PSEUDO_RE = /:(?!first-child\b|last-child\b|nth-child\b|root\b)[A-Za-z_-]/i

function evalCssSimple(html, cssExpr, opts = {}) {
  let raw = String(cssExpr || '').trim().replace(/^@+/, '')
  if (/^css:/i.test(raw)) raw = raw.replace(/^css:/i, '').trim()
  if (!raw) return { __unsupported: raw }
  // 任何未实现伪类 / 非法括号立即 unsupported（允许属性选择器 [attr=val] 与 :nth-child(n) 的括号）
  const stripped = raw.replace(/\[[^\]]*\]/g, '').replace(/:nth-child\(\s*-?\d+\s*\)/gi, '')
  if (CSS_UNSUPPORTED_PSEUDO_RE.test(stripped) || /[(){}[\]]/.test(stripped)) return { __unsupported: raw }

  // 按最后一个 @ 拆选择器与取值尾段（@css: 前缀已由调用方去掉）
  let selector = raw, tail = ''
  const at = raw.lastIndexOf('@')
  if (at > 0) { selector = raw.slice(0, at).trim(); tail = raw.slice(at + 1).trim() }
  if (!selector) return { __unsupported: raw }

  // 复合选择器解析（逗号并集 → 组合器序列 → 简单选择器）
  let groups
  try { groups = parseCssSelectorList(selector) }
  catch (e) { return { __unsupported: raw } }
  if (!groups) return { __unsupported: raw }

  const root = html && html.__domRoot ? html.__domRoot : parseHtmlDom(html)
  const matched = []
  for (const seq of groups) {
    let cur = [root]
    for (const item of seq) {
      if (item.comb === ' ') {
        const pool = descendants(cur)
        cur = pool.filter(n => cssMatchesSimple(n, item.sel))
      } else if (item.comb === '>') {
        const pool = []
        for (const n of cur) for (const c of n.children || []) pool.push(c)
        cur = pool.filter(n => cssMatchesSimple(n, item.sel))
      } else if (item.comb === '+' || item.comb === '~') {
        const pool = []
        for (const n of cur) {
          const sibs = (n.parent && n.parent.children) || []
          const idx = sibs.indexOf(n)
          if (idx < 0) continue
          if (item.comb === '+') { if (sibs[idx + 1]) pool.push(sibs[idx + 1]) }
          else for (let j = idx + 1; j < sibs.length; j++) pool.push(sibs[j])
        }
        cur = pool.filter(n => cssMatchesSimple(n, item.sel))
      }
    }
    for (const n of cur) if (n && n.tag !== '#root' && !matched.includes(n)) matched.push(n)
  }
  if (opts.asHtml) return matched.length === 1 ? nodeHtml(matched[0]) : matched.map(nodeHtml)
  const vals = matched.map(n => tail ? legadoValueFromNode(n, tail) : nodeAllText(n))
  return vals.length === 1 ? vals[0] : vals
}

/** 解析逗号并集 + 组合器序列；语法超出子集抛错（由调用方转 __unsupported） */
function parseCssSelectorList(selector) {
  const groups = []
  for (const part of splitCssTop(selector, ',')) {
    const s = part.trim()
    if (!s) throw new Error('empty selector')
    const seq = []
    const tokens = tokenizeCssCombinators(s)
    for (let i = 0; i < tokens.length; i++) {
      const cs = tokens[i].sel.trim()
      if (!cs) throw new Error('empty compound')
      validateCssSimple(cs)
      // tokens[i].comb 表示「tokens[i] 与前一段之间」的组合器，故用于第 i 段自身（i=0 恒为空格）
      seq.push({ comb: i === 0 ? ' ' : tokens[i].comb, sel: cs })
    }
    if (!seq.length) throw new Error('no compound')
    groups.push(seq)
  }
  return groups.length ? groups : null
}

/** 按顶层分隔符切分（跳过 [] 属性内） */
function splitCssTop(s, sep) {
  const out = []
  let cur = '', depth = 0
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '[') depth++
    else if (ch === ']') depth--
    if (depth < 0) throw new Error('unbalanced ]')
    if (ch === sep && depth === 0) { out.push(cur); cur = ''; continue }
    cur += ch
  }
  if (depth !== 0) throw new Error('unbalanced [')
  out.push(cur)
  return out
}

/** 拆组合器：返回 [{sel, comb}]，comb 为「该段与前一段之间的组合器」 */
function tokenizeCssCombinators(s) {
  const parts = []
  let cur = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (ch === '[') {
      const end = s.indexOf(']', i)
      if (end < 0) throw new Error('unclosed [')
      cur += s.slice(i, end + 1); i = end; continue
    }
    if (ch === '>' || ch === '+' || ch === '~') {
      if (cur.trim()) parts.push({ type: 'sel', val: cur.trim() })
      cur = ''
      parts.push({ type: 'comb', val: ch })
      continue
    }
    if (/\s/.test(ch)) {
      if (cur.trim()) { parts.push({ type: 'sel', val: cur.trim() }); cur = '' }
      continue
    }
    cur += ch
  }
  if (cur.trim()) parts.push({ type: 'sel', val: cur.trim() })
  const out = []
  let pending = ' '
  for (const p of parts) {
    if (p.type === 'comb') pending = p.val
    else { out.push({ sel: p.val, comb: pending }); pending = ' ' }
  }
  return out
}

/** 校验单个简单选择器：只允许白名单，其余（含未实现伪类）抛错 */
function validateCssSimple(cs) {
  if (CSS_UNSUPPORTED_PSEUDO_RE.test(cs)) throw new Error('unsupported pseudo')
  // 属性选择器单独校验
  const attrs = cs.match(/\[[^\]]*\]/g) || []
  for (const a of attrs) {
    if (!/^\[\s*[A-Za-z_:][\w:.-]*\s*(?:=\s*['"]?[^'"\]]*['"]?)?\s*\]$/.test(a)) throw new Error('invalid attr')
  }
  const pseudo = cs.match(/:(?:first-child|last-child|nth-child\(\s*-?\d+\s*\)|root)\b/gi) || []
  const base = cs.replace(/\[[^\]]*\]/g, '').replace(/:(?:first-child|last-child|nth-child\(\s*-?\d+\s*\)|root)(?![A-Za-z0-9_-])/gi, '').trim()
  if (/[(){}[\]@>+,~:]/.test(base)) throw new Error('invalid char')
  // 允许 base 为空（纯属性或纯伪类选择器，如 [href] / :first-child）
  if (base && !/^(?:\*|[A-Za-z][\w-]*(?:\.[A-Za-z_-][\w-]*)*|[.#][A-Za-z_-][\w-]*(?:\.[A-Za-z_-][\w-]*)*)$/.test(base))
    throw new Error('invalid compound')
  if (pseudo.length && !attrs.length && !base && pseudo.length > 1) throw new Error('unsupported pseudo combo')
}

/** 判断单个元素是否匹配简单选择器（白名单内） */
function cssMatchesSimple(node, cs) {
  const pseudo = cs.match(/:(first-child|last-child|nth-child\(\s*(-?\d+)\s*\)|root)(?![A-Za-z0-9_-])/g) || []
  const attrPart = cs.match(/\[([^\]]+)\]/g) || []
  let base = cs.replace(/\[[^\]]*\]/g, '').replace(/:(?:first-child|last-child|nth-child\(\s*-?\d+\s*\)|root)(?![A-Za-z0-9_-])/gi, '')
  base = base.trim()
  if (base && base !== '*') {
    let tag = '', ids = [], classes = []
    if (base.startsWith('#')) {
      const m = base.match(/^#([A-Za-z_-][\w-]*)/)
      if (!m) return false
      ids.push(m[1].toLowerCase()); base = base.slice(m[0].length)
    }
    for (const c of base.match(/\.[A-Za-z_-][\w-]*/g) || []) classes.push(c.slice(1).toLowerCase())
    let rest = base.replace(/\.[A-Za-z_-][\w-]*/g, '')
    if (rest) tag = rest.toLowerCase()
    if (tag && tag !== '*' && node.tag !== tag) return false
    if (ids.length && String(node.attrs.id || '').toLowerCase() !== ids[0]) return false
    const nodeCls = String(node.attrs.class || '').toLowerCase().split(/\s+/).filter(Boolean)
    if (classes.length && !classes.every(c => nodeCls.includes(c))) return false
  }
  for (const a of attrPart) {
    const m = a.match(/^\[\s*([A-Za-z_:][\w:.-]*)\s*(?:=\s*['"]?([^'"\]]*)['"]?)?\s*\]$/)
    if (!m) return false
    const v = node.attrs[m[1].toLowerCase()]
    if (v == null) return false
    if (m[2] !== undefined && String(v) !== m[2]) return false
  }
  for (const p of pseudo) {
    const sibs = (node.parent && node.parent.children) || []
    if (p === ':root') { if (node.parent && node.parent.tag !== '#root') return false }
    else if (p === ':first-child') { if (sibs[0] !== node) return false }
    else if (p === ':last-child') { if (sibs[sibs.length - 1] !== node) return false }
    else {
      const m = p.match(/:nth-child\(\s*(-?\d+)\s*\)/)
      if (m) {
        const n = Number(m[1]) // CSS 1-based
        const idx = sibs.indexOf(node) + 1
        if (idx !== (n < 0 ? sibs.length + 1 + n : n)) return false
      }
    }
  }
  return true
}

/** 求值一条不含连接符的 Legado Default 规则（在给定 HTML 或 DOM 根上） */
function evalLegadoSingle(htmlOrRoot, expr, opts = {}) {
  let e = String(expr || '').trim().replace(/^@+/, '')
  // @css: 简单 CSS 子集：按最后一个 @ 拆尾段，整体交 evalCssSimple（不走 Legado 分步）
  if (/^css:/i.test(e)) {
    const at = e.lastIndexOf('@')
    const cssPart = at > 0 ? e.slice(0, at) : e
    const tail = at > 0 ? e.slice(at + 1) : ''
    return evalCssSimple(htmlOrRoot, cssPart.replace(/^css:/i, '') + (tail ? '@' + tail : ''), opts)
  }
  // 尾段 ##正则##替换（可选 ### 仅首个）
  let replaceSpec = null
  const rg = e.match(/##([^#]+)##(?:###|\s*$)/)
  if (rg) { replaceSpec = rg[1]; e = e.slice(0, rg.index).trim() }

  const root = htmlOrRoot && htmlOrRoot.__domRoot ? htmlOrRoot.__domRoot : parseHtmlDom(htmlOrRoot)
  const steps = splitLegadoSteps(e)
  let nodes = [root]
  // 前 n-1 段逐级作用于元素集合
  for (let i = 0; i < steps.length - 1; i++) {
    const raw = steps[i].trim()
    if (!raw) continue
    const parsed = parseLegadoSelector(raw)
    let next = []
    for (const p of parsed.selectors) next = next.concat(selectDefaultStep(nodes, p))
    nodes = applyLegadoIndexes(next, parsed)
    if (!nodes.length) break
  }
  // 最后一段：纯取值名（text/href/...）直接从当前集合取值；含选择器/索引则先筛元素再取文本。
  // 注意不带 @ 的单段规则如 "tag.a!0:2"：steps 只有一段，此时 nodes 仍是 [root]，需先跑选择器。
  const finalRaw = steps[steps.length - 1].trim()
  const isPureValue = /^(?:text|textnodes|texts|owntext|html|outerhtml|all|[a-z][\w-]*)$/i.test(finalRaw)
    && !/^(?:tag|class|id|text|children)[.:!\[]/.test(finalRaw)
    && !/[.!:\[]/.test(finalRaw)
  if (steps.length > 1 && isPureValue) {
    const vals = nodes.map(n => legadoValueFromNode(n, finalRaw)).filter(v => v !== '')
    return vals.length === 1 ? vals[0] : vals
  }
  const parsedFinal = parseLegadoSelector(finalRaw)
  let finalNodes = []
  for (const p of parsedFinal.selectors) finalNodes = finalNodes.concat(selectDefaultStep(nodes, p))
  finalNodes = applyLegadoIndexes(finalNodes, parsedFinal)
  // 单段/选择器末段规则：bookList 场景(asHtml)返回行 HTML 片段供字段规则求值；
  // 普通取值场景取元素全部文本（含后代）。若末段是纯取值名且 steps=1 则按属性值取。
  const vals = finalNodes.map(n => isPureValue ? legadoValueFromNode(n, finalRaw) : (opts.asHtml ? nodeHtml(n) : nodeAllText(n)))
  return vals.length === 1 ? vals[0] : vals
}

/** Legado 复合连接符：&& 合并、|| 取首个非空、%% 交错（切分跳过 []/() 平衡组） */
function splitLegadoConnectors(expr) {
  const out = []
  let cur = '', depth = 0
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]
    if (ch === '[' || ch === '(') depth++
    else if (ch === ']' || ch === ')') depth = Math.max(0, depth - 1)
    const two = expr.slice(i, i + 2)
    if (depth === 0 && (two === '&&' || two === '||' || two === '%%')) {
      out.push({ op: two, expr: cur }); cur = ''; i++; continue
    }
    cur += ch
  }
  out.push({ op: null, expr: cur })
  return out
}

function toArr(v) { return v == null ? [] : (Array.isArray(v) ? v : [v]) }

/** Legado 方言总入口；非方言返回 undefined 以便原路径逐字节处理 */
function evalLegadoDialect(html, expr, opts = {}) {
  const e = String(expr || '').trim()
  if (!isLegadoDialect(e)) return undefined
  const segs = splitLegadoConnectors(e)
  if (segs.length === 1) {
    return evalLegadoSingle(html, segs[0].expr, opts)
  }
  const op = segs[0].op
  if (op === '||') {
    const parts = segs.filter(s => s.expr != null).map(s => evalLegadoSingle(html, s.expr, opts))
    if (parts.some(v => v && v.__unsupported)) return { __unsupported: expr }
    for (const v of parts) if (v !== '' && v != null && toArr(v).length) return v
    return []
  }
  if (op === '&&') {
    const parts = segs.filter(s => s.expr != null).map(s => evalLegadoSingle(html, s.expr, opts))
    if (parts.some(v => v && v.__unsupported)) return { __unsupported: expr }
    const vals = parts.map(toArr).flat()
    return vals.length === 1 ? vals[0] : vals
  }
  if (op === '%%') {
    const parts = segs.filter(s => s.expr != null).map(s => evalLegadoSingle(html, s.expr, opts))
    if (parts.some(v => v && v.__unsupported)) return { __unsupported: expr }
    const arrays = parts.map(toArr)
    const out = []
    const max = Math.max(0, ...arrays.map(a => a.length))
    for (let i = 0; i < max; i++) for (const a of arrays) if (a[i] !== undefined) out.push(a[i])
    return out.length === 1 ? out[0] : out
  }
  return undefined
}

/** CSS 极简选择器：.class / tag / #id / a[attr] —— 用正则从 HTML 里粗提取 */
function cssSelect(html, expr, opts = {}) {
  // Legado Default 方言 P0：只在含明确方言标志时走新分支，旧语法逐字节走原路径
  const dialect = isLegadoDialect(expr) ? evalLegadoDialect(html, expr, opts) : undefined
  if (dialect !== undefined) return dialect
  // 形如 ".book-name@text" / "a@href" / "div.item h3@text"
  const at = expr.lastIndexOf('@')
  let selector = expr, attr = 'text'
  if (at > 0) { selector = expr.slice(0, at).trim(); attr = expr.slice(at + 1).trim() }
  const out = []

  if (attr === 'text' || attr === 'textNodes' || attr === 'texts') {
    // 抓标签/类内部文本
    let re
    if (selector.startsWith('.')) re = new RegExp('<[^>]+class=["\'][^"\']*\\b' + escapeRe(selector.slice(1)) + '\\b[^"\']*["\'][^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    else if (selector.startsWith('#')) re = new RegExp('<[^>]+id=["\']' + escapeRe(selector.slice(1)) + '["\'][^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    else re = new RegExp('<' + escapeRe(selector) + '\\b[^>]*>([\\s\\S]*?)<\\/[^>]+>', 'gi')
    let m
    while ((m = re.exec(html)) !== null) out.push(stripTags(m[1]).trim())
  } else {
    // 抓属性值（href/src 等）
    const re = new RegExp('<[^>]+' + escapeRe(attr) + '=["\']([^"\']+)["\'][^>]*>', 'gi')
    let m
    while ((m = re.exec(html)) !== null) out.push(m[1])
  }
  return out.length === 1 ? out[0] : out
}

function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') }
function stripTags(s) { return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&') }

function isJson(text) {
  const s = String(text || '').trim()
  return s.startsWith('{') || s.startsWith('[')
}

/** 对一段响应套用一个规则表达式，返回值（可能是数组） */
function evalOne(text, expr, opts = {}) {
  if (!expr) return undefined
  const e = String(expr).trim()
  if (isUnsupported(e)) return { __unsupported: e }

  if (isJson(text)) {
    let obj
    try { obj = JSON.parse(text) } catch (e2) { return undefined }
    const v = jsonPath(obj, e)
    if (v !== undefined) return v
    // JSON 里也可能用 @ 取属性
    const at = e.lastIndexOf('@')
    if (at > 0) return jsonPath(obj, e.slice(0, at))
    return undefined
  }
  // HTML：CSS / 正则
  if (e.startsWith('##') && e.endsWith('##')) {
    const body = e.slice(2, -2)
    try {
      const re = new RegExp(body, 'g')
      const out = []
      let m
      while ((m = re.exec(text)) !== null) out.push(m[1] != null ? m[1] : m[0])
      return out.length === 1 ? out[0] : out
    } catch (err) { return undefined }
  }
  return cssSelect(text, e, opts)
}

/**
 * 搜索地址是否「主体整体靠 JS 生成」（纯 JS 源）——即去掉 {{key}}/{{page}}、空白后，
 * 仍是 JS 表达式，或以 @js:/<js 开头。仅某字段含 JS、主体是普通 URL 的不算。
 * 依据：方案 Top1「只有 searchUrl 主体整体靠 JS 生成才 unsupported」。
 * 注意：普通 URL 查询串里带 java./webView:true 等字样不算主体 JS（以协议头判定为准）。
 */
function isPureJsSearchUrl(expr) {
  let s = String(expr == null ? '' : expr).trim()
  if (!s) return false
  if (/^@js:/i.test(s) || /^<js[\s>]/i.test(s)) return true
  // 主体是 Java/eval/$.ajax 调用 → 纯 JS（即便内部字符串含 //，不能当普通 URL）
  if (/^(?:java\.|java\s*[\(\[])|\beval\s*\(|^\$\.(?:ajax|get|post)\b/i.test(s)) return true
  // 普通 URL（含 //、协议头、@js 出现在 query/字段里）一律不算主体 JS
  if (/^https?:\/\//i.test(s) || /\/\//.test(s)) return false
  // 去掉 {{key}}/{{page}} 渲染占位后仍剩 JS 表达式主体
  s = s.replace(/\{\{\s*(?:key|page)\s*\}\}/gi, '').trim()
  if (!s) return false
  if (/\bjava\.(?:ajax|get|post|getCookie|startBrowser)|\beval\s*\(/i.test(s)) return true
  return false
}

/**
 * 是否含 legado 高级语法（需要 JS 引擎，本求值器不支持）。
 * 通用判定：规则任意片段含 JS 关键字即为 true（供 evalOne/applyRule 使用，语义不变）。
 * searchUrl 的「整体纯 JS」判定请用 isPureJsSearchUrl，别把「某字段含 JS 的普通 URL」误判为纯 JS。
 */
function isUnsupported(expr) {
  const e = String(expr || '')
  return /@js:|<js|java\.|\{\{java|webView|eval\s*\(/.test(e)
}

/** 复合规则：&& 取两者组合（简化为都求值后合并），|| 取第一个非空，否则整体当一个表达式 */
function applyRule(text, expr, opts = {}) {
  if (!expr) return undefined
  const s = String(expr)
  if (s.includes('||')) {
    const parts = s.split('||').map(p => evalOne(text, p, opts))
    if (parts.some(v => v && v.__unsupported)) return { __unsupported: s }
    return parts.find(v => v !== undefined && v !== '')
  }
  if (s.includes('&&')) {
    const vals = s.split('&&').map(p => evalOne(text, p, opts))
    if (vals.some(v => v && v.__unsupported)) return { __unsupported: s }
    // 简化：返回每个片段结果的笛卡尔拼装（多数用于字段拼接，这里取首个非空）
    return vals.find(v => v !== undefined && v !== '')
  }
  return evalOne(text, s, opts)
}

/**
 * 从搜索响应里提取书单
 * @returns {{items:[{name,bookUrl,intro,...}], unsupported:boolean}}
 */
function extractBookList(text, ruleSearch) {
  const rr = typeof ruleSearch === 'string' ? safeParseObj(ruleSearch) : (ruleSearch || {})
  const bookListExpr = rr.bookList || rr.bookListCss || rr.bookListXPath
  const isDialectList = isLegadoDialect(String(bookListExpr || ''))
  let listRaw = applyRule(text, bookListExpr, isDialectList ? { asHtml: true } : {})
  if (!listRaw || listRaw.__unsupported) return { items: [], unsupported: !!(listRaw && listRaw.__unsupported) }

  let rows = Array.isArray(listRaw) ? listRaw : [listRaw]
  // 方言 bookList 且返回 HTML 片段数组：在行片段上跑字段规则拼 item（旧语法/JSON 路径逐字节不变）
  const htmlRows = isDialectList && rows.some(r0 => typeof r0 === 'string' && /<[^>]+>/.test(r0))
  const items = []
  for (const row of rows) {
    let name, bookUrl, intro, author
    if (htmlRows && typeof row === 'string' && /<[^>]+>/.test(row)) {
      name = pick(row, applyRuleObj(row, rr.name, row))
      bookUrl = pick(row, applyRuleObj(row, rr.bookUrl, row))
      intro = pick(row, applyRuleObj(row, rr.intro, row))
      author = pick(row, applyRuleObj(row, rr.author, row))
    } else if (typeof row === 'string') {
      bookUrl = row
      name = ''
    } else if (row && typeof row === 'object') {
      name = pick(row, applyRuleObj(text, rr.name, row))
      bookUrl = pick(row, applyRuleObj(text, rr.bookUrl, row))
      intro = pick(row, applyRuleObj(text, rr.intro, row))
      author = pick(row, applyRuleObj(text, rr.author, row))
    }
    if (name || bookUrl) items.push({ name: String(name || ''), bookUrl: String(bookUrl || ''), intro: String(intro || ''), author: String(author || '') })
  }
  return { items, unsupported: false }
}

function safeParseObj(s) { try { return JSON.parse(s) } catch (e) { return {} } }
function applyRuleObj(text, expr, row) {
  if (!expr) return undefined
  const e = String(expr)
  const r = (row && typeof row === 'object') ? row : {}
  // 规则相对行取值：{{$.title}} / {{@@title@text}} / $.title / @title / 纯字段名
  let m = e.match(/\{\{\$?\.?([^}]+)\}\}/)
  if (m) {
    const key = m[1].trim()
    // 先当行属性名取（如 {{$.title}} → row.title）
    const direct = r[key]
    if (direct !== undefined && direct !== null) return direct
    // 取不到时：把 {{...}} 内的整段当选择器/正则求值（如 {{@@.view@span@text}}、{{@@title@text}}）
    // 去掉 legado 变量前缀 @ 后交给 evalOne；这样 CSS/正则选择式可正确求值而非取空。
    const inner = key.replace(/^@+/, '')
    const viaText = evalOne(text, inner)
    if (viaText !== undefined && viaText !== null && !(viaText && viaText.__unsupported)) return viaText
    return ''
  }
  if (e.startsWith('$.') || e.startsWith('$..')) return jsonPath(r, e)
  if (e.startsWith('@')) {
    const v = r[e.slice(1)]
    if (v !== undefined) return v
    return evalOne(text, e.replace(/^@+/, ''))
  }
  if (/^[A-Za-z_][\w]*$/.test(e)) return r[e]
  // Legado 方言字段规则必须在 row HTML 片段上求值，避免 tag.a@href 抓全页；
  // 仅方言规则走此分支，旧语法（.class/#id/裸tag/##regex##/JSONPath）逐字节走原路径。
  if (isLegadoDialect(e) && row != null && typeof row === 'string' && /<[^>]+>/.test(row)) {
    const v = applyRule(row, e)
    if (v !== undefined && !(v && v.__unsupported)) return v
  }
  return applyRule(text, e)
}
function pick(row, v) {
  if (v && v.__unsupported) return ''
  return Array.isArray(v) ? v[0] : v
}

/** 构造搜索请求（渲染 {{key}}/{{page}}，处理 POST/header/charset，相对路径拼基准） */
function buildSearchRequest(source, keyword, page = 1) {
  let s = String(source.searchUrl || '').trim()
  // 只有 searchUrl 主体整体靠 JS 生成才算纯 JS 请求；普通 URL 里某字段含 JS 照常发请求
  const isJs = isPureJsSearchUrl(s)
  s = s.replace(/\{\{key\}\}/gi, encodeURIComponent(keyword))
      .replace(/\{\{page\}\}/gi, String(page))

  // URL 选项串：对齐 Legado AnalyzeUrl.paramPattern = \s*,\s*(?=\{)，即逗号后紧跟 { 才算选项分隔。
  // 兼容本引擎原有的 ",POST" 简写。必须在拼基准 URL 之前剥离，否则会把 {…} 一起拼进路径。
  let method = 'GET', body = undefined
  let comma = -1
  const optMatch = s.match(/,\s*(?=\{)/)
  if (optMatch) comma = optMatch.index
  else {
    // 旧写法 "url,POST"（无大括号）：仅当逗号后整段是 POST 才当选项
    const c2 = s.indexOf(',')
    if (c2 > 0 && /^\s*POST\s*$/i.test(s.slice(c2 + 1))) comma = c2
  }
  if (comma > 0) {
    const options = s.slice(comma + 1)
    if (/POST/i.test(options)) {
      method = 'POST'
      body = `key=${encodeURIComponent(keyword)}&page=${page}`
    }
    s = s.slice(0, comma).trim()
  }

  // 相对路径拼基准（Legado NetworkUtils.getAbsoluteURL: new URL(relative, base)）：
  //  '/s.php' → 根路径；'s.php' → 相对 bookSourceUrl 所在目录；bookSourceUrl 带路径时以其目录为基准。
  // 纯 JS 源不拼；拼不出来留给 checker.js 的 no_url 兜底判定。
  if (!isJs && s && !/^https?:\/\//i.test(s)) {
    const base = String((source && source.bookSourceUrl) || '').split(',')[0].trim()
    if (/^https?:\/\//i.test(base)) {
      try { s = new URL(s, base).href } catch (e) { /* 保留原值，由 checker 判 no_url */ }
    }
  }

  let headers = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Mobile Safari/537.36' }
  if (source.header) {
    try {
      const h = JSON.parse(source.header)
      if (h && typeof h === 'object' && !h.__unsupported) headers = Object.assign(headers, h)
    } catch (e) { /* header 是 @js: 时忽略 */ }
  }
  return { url: s, method, body, headers, isJs, charset: '', page }
}

module.exports = {
  jsonPath, cssSelect, evalOne, applyRule, extractBookList,
  buildSearchRequest, isUnsupported, isPureJsSearchUrl, isJson, stripTags, deepFind,
  evalLegadoDialect,
  pickValue: applyRuleObj
}
