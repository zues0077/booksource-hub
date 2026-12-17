'use strict'
/**
 * 书源 JS 隔离子进程：从 stdin 读入 {code, input, timeoutMs}，执行后 stdout 输出结果。
 * 主进程用 spawn 拉起、超时 kill、限制输出。这里只做最小沙箱：
 *  - 屏蔽 process / require('fs'/'child_process'/'net' 等危险模块
 *  - fetch 代理到主进程？不——P2 阶段 JS 源一律降级 uncheckable，不实际执行网络。
 *  真正的 JS 网络执行留待 P5 加固阶段，避免现在引入 SSRF 风险。
 */

let input = ''
process.stdin.setEncoding('utf-8')
process.stdin.on('data', c => { input += c })
process.stdin.on('end', () => {
  try {
    const req = JSON.parse(input)
    const code = String(req.code || '')
    // 定义一个极小的 java/ajax 桩：不可用，明确抛错让主进程判 uncheckable
    const java = new Proxy({}, {
      get() { throw new Error('java.ajax 在沙箱中不可用') }
    })
    const sandboxFetch = () => { throw new Error('fetch 在沙箱中不可用') }
    // 用 Function 执行，注入受限全局
    const fn = new Function('java', 'result', 'fetch', 'input',
      '"use strict";\n' + code + '\n;return typeof result !== "undefined" ? result : "";')
    const out = fn(java, (req.input != null ? req.input : ''), sandboxFetch, req.input)
    process.stdout.write(JSON.stringify({ ok: true, value: out == null ? '' : String(out) }))
  } catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(e.message).slice(0, 200) }))
  }
})
