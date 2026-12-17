'use strict'
/**
 * JS 沙箱封装：spawn 子进程执行书源 JS，超时 kill，输出限长。
 * 目前只做求值，不开放网络（java.ajax/fetch 在 worker 里不可用 → 判 uncheckable）。
 */

const { spawn } = require('node:child_process')
const path = require('node:path')

const WORKER = path.join(__dirname, 'js-worker.js')

/**
 * @param {string} code 书源 JS 代码
 * @param {*} input 输入
 * @param {number} timeoutMs 超时
 * @returns {Promise<{ok:boolean, value?:string, error?:string}>}
 */
function runJs(code, input, timeoutMs = 5000) {
  return new Promise(resolve => {
    let child
    try {
      child = spawn(process.execPath, [WORKER], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) { return resolve({ ok: false, error: 'spawn 失败: ' + e.message }) }

    let out = '', err = '', done = false
    const timer = setTimeout(() => {
      if (!done) { done = true; try { child.kill('SIGKILL') } catch (e) {} resolve({ ok: false, error: 'JS 执行超时' }) }
    }, timeoutMs)

    child.stdout.on('data', c => { out += c; if (out.length > 100000) { try { child.kill('SIGKILL') } catch (e) {} } })
    child.stderr.on('data', c => { err += c })
    child.on('close', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      try {
        const r = JSON.parse(out)
        resolve(r)
      } catch (e) {
        resolve({ ok: false, error: 'JS 输出解析失败' + (err ? ': ' + err.slice(0, 80) : '') })
      }
    })
    child.on('error', e => {
      if (done) return
      done = true; clearTimeout(timer)
      resolve({ ok: false, error: '子进程错误: ' + e.message })
    })

    child.stdin.write(JSON.stringify({ code, input, timeoutMs: timeoutMs - 500 }))
    child.stdin.end()
  })
}

module.exports = { runJs }
