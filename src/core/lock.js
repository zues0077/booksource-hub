'use strict'
/**
 * 零依赖进程内串行锁：同一 key 的异步任务严格排队，不同 key 可并行。
 * 用途：把"读整池 → await 网络 → 写整池"包进同一把锁，避免并发时旧快照覆盖新数据。
 * 注意：仅保护单 Node 进程内的并发；多实例/多容器场景需要文件锁或外部存储（本项目单容器部署）。
 */

const tails = new Map()

/**
 * 在锁内执行 fn。同一 key 的任务按调用顺序串行，前一个完成（或失败）后下一个才开始。
 * @param {string} key 锁键（如 'pool:sources'）
 * @param {Function} fn 异步函数
 * @returns {Promise} fn 的结果
 */
function withLock(key, fn) {
  const prev = tails.get(key) || Promise.resolve()
  // 无论前一个成功失败，都继续往下走；用 then 串联保证顺序
  const next = prev.then(() => fn(), () => fn())
  // tails 保存一个"不会因业务 reject 而中断链"的承诺
  const tail = next.then(() => {}, () => {})
  tails.set(key, tail)
  // 链尾清理，避免 Map 无限增长
  tail.then(() => { if (tails.get(key) === tail) tails.delete(key) })
  return next
}

module.exports = { withLock }
