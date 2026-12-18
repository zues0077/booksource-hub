/* QR Code Model 2 编码器（纯前端、零依赖）
 * 支持 byte 模式、纠错级别 L/M/Q/H、版本 1-40 自动选择。
 * 输出布尔矩阵，供本页绘制二维码图片/位图。
 * 算法参考 QR Code Model 2 规范（ISO/IEC 18004），实现为自包含紧凑版。
 */
(function (global) {
  'use strict'

  // GF(256) 查表：QR 使用本原多项式 0x11d
  const EXP = new Uint8Array(512)
  const LOG = new Uint8Array(256)
  ;(function initGalois() {
    let x = 1
    for (let i = 0; i < 255; i++) {
      EXP[i] = x
      LOG[x] = i
      x <<= 1
      if (x & 0x100) x ^= 0x11d
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
  })()
  function gfMul(a, b) { return (a && b) ? EXP[LOG[a] + LOG[b]] : 0 }

  function gfPolyScale(p, scalar) {
    const out = new Uint8Array(p.length)
    for (let i = 0; i < p.length; i++) out[i] = gfMul(p[i], scalar)
    return out
  }
  function gfPolyAdd(p, q) {
    const out = new Uint8Array(p.length)
    for (let i = 0; i < p.length; i++) out[i] = p[i] ^ (q[i] || 0)
    return out
  }
  function gfPolyMul(p, q) {
    const out = new Uint8Array(p.length + q.length - 1)
    for (let i = 0; i < p.length; i++)
      for (let j = 0; j < q.length; j++)
        out[i + j] ^= gfMul(p[i], q[j])
    return out
  }
  // 生成多项式：∏(x - α^i)，i=0..degree-1
  function rsGenerator(degree) {
    let g = new Uint8Array([1])
    for (let i = 0; i < degree; i++) g = gfPolyMul(g, new Uint8Array([1, EXP[i]]))
    return g
  }
  // Reed-Solomon 纠错码字
  function rsEncode(data, ecLen) {
    const gen = rsGenerator(ecLen)
    const res = new Uint8Array(data.length + ecLen)
    res.set(data)
    for (let i = 0; i < data.length; i++) {
      const coef = res[i]
      if (coef) {
        for (let j = 0; j < gen.length; j++) res[i + j] ^= gfMul(gen[j], coef)
      }
    }
    return res.slice(data.length)
  }

  // 每版本每纠错级别：每块总码字数、数据码字数、分组数
  // 索引按 [ecLevel][version]，version 1..40（下标 0 留空）
  // 采用 Nayuki QR 库公开的规范表（结构紧凑、经过广泛验证）
  const ECC_CODEWORDS_PER_BLOCK = {
    L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
    Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
    H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30]
  }
  const NUM_ERROR_CORRECTION_BLOCKS = {
    L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
    M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
    Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
    H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81]
  }
  function getNumRawDataModules(ver) {
    // 功能图形之外的可用模块数（含格式/版本信息等所有数据模块位）
    let result = (16 * ver + 128) * ver + 64
    if (ver >= 2) {
      const numAlign = Math.floor(ver / 7) + 2
      result -= (25 * numAlign - 10) * numAlign - 55
      if (ver >= 7) result -= 36
    }
    return result
  }
  function getNumDataCodewords(ver, ecl) {
    return Math.floor(getNumRawDataModules(ver) / 8)
      - ECC_CODEWORDS_PER_BLOCK[ecl][ver] * NUM_ERROR_CORRECTION_BLOCKS[ecl][ver]
  }

  // 位缓冲：appendBits
  function BitBuffer() { this.bits = [] }
  BitBuffer.prototype.appendBits = function (val, len) {
    for (let i = len - 1; i >= 0; i--) this.bits.push((val >>> i) & 1)
  }

  // 把字符按 UTF-8 编码成字节（byte 模式承载标准 URL 文本）
  function toUtf8Bytes(str) {
    const out = []
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i)
      if (c < 0x80) out.push(c)
      else if (c < 0x800) out.push(0xC0 | (c >> 6), 0x80 | (c & 0x3F))
      else if (c >= 0xD800 && c <= 0xDBFF && i + 1 < str.length) {
        const c2 = str.charCodeAt(i + 1)
        if (c2 >= 0xDC00 && c2 <= 0xDFFF) {
          c = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00)
          i++
          out.push(0xF0 | (c >> 18), 0x80 | ((c >> 12) & 0x3F), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F))
          continue
        }
        out.push(0xEF, 0xBF, 0xBD)
      } else out.push(0xE0 | (c >> 12), 0x80 | ((c >> 6) & 0x3F), 0x80 | (c & 0x3F))
    }
    return out
  }

  // 掩码函数：返回 (x,y) 是否翻转
  const MASKS = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x, y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
    (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
    (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
    (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0
  ]

  // 二维码主类
  function QrCode(version, ecl, dataCodewords) {
    this.version = version
    this.ecl = ecl
    this.size = version * 4 + 17
    this.modules = new Array(this.size)
    this.isFunction = new Array(this.size)
    for (let i = 0; i < this.size; i++) {
      this.modules[i] = new Uint8Array(this.size)
      this.isFunction[i] = new Uint8Array(this.size)
    }
    this.drawFunctionPatterns()
    const allCodewords = this.addEccAndInterleave(dataCodewords)
    this.drawCodewords(allCodewords)
    // 选最优掩码
    let minPenalty = Infinity, bestMask = 0
    for (let m = 0; m < 8; m++) {
      this.applyMask(m)
      this.drawFormatBits(m)
      const p = this.getPenalty()
      if (p < minPenalty) { minPenalty = p; bestMask = m }
      this.applyMask(m) // 撤销
    }
    this.applyMask(bestMask)
    this.drawFormatBits(bestMask)
    this.mask = bestMask
  }
  QrCode.prototype.setFunctionModule = function (x, y, isDark) {
    this.modules[y][x] = isDark ? 1 : 0
    this.isFunction[y][x] = 1
  }
  QrCode.prototype.drawFunctionPatterns = function () {
    const n = this.size
    // 定位图形 + 分隔
    this.drawFinderPattern(3, 3)
    this.drawFinderPattern(n - 4, 3)
    this.drawFinderPattern(3, n - 4)
    // 对齐图形
    if (this.version >= 2) {
      const numAlign = Math.floor(this.version / 7) + 2
      const step = (this.version === 32) ? 26 : Math.ceil((this.version * 4 + 4) / (numAlign * 2 - 2)) * 2
      const pos = []
      for (let i = 0; i < numAlign; i++) pos.push(6 + i * step)
      for (let i = 0; i < numAlign; i++)
        for (let j = 0; j < numAlign; j++) {
          if ((i === 0 && j === 0) || (i === 0 && j === numAlign - 1) || (i === numAlign - 1 && j === 0)) continue
          this.drawAlignmentPattern(pos[i], pos[j])
        }
    }
    // 定时图形
    for (let i = 0; i < n; i++) {
      if (!this.isFunction[6][i]) this.setFunctionModule(i, 6, i % 2 === 0)
      if (!this.isFunction[i][6]) this.setFunctionModule(6, i, i % 2 === 0)
    }
    // 格式信息占位（先用 0 画，drawFormatBits 覆盖）
    this.drawFormatBits(0)
    // 版本信息（version >= 7）
    if (this.version >= 7) this.drawVersion()
  }
  QrCode.prototype.drawFinderPattern = function (x, y) {
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const xx = x + dx, yy = y + dy
        if (0 <= xx && xx < this.size && 0 <= yy && yy < this.size) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy))
          this.setFunctionModule(xx, yy, dist !== 2 && dist !== 4)
        }
      }
  }
  QrCode.prototype.drawAlignmentPattern = function (x, y) {
    for (let dy = -2; dy <= 2; dy++)
      for (let dx = -2; dx <= 2; dx++)
        this.setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
  }
  QrCode.prototype.drawFormatBits = function (mask) {
    const eclFmt = { L: 1, M: 0, Q: 3, H: 2 }[this.ecl]
    let data = (eclFmt << 3) | mask
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const n = this.size
    for (let i = 0; i <= 5; i++) this.setFunctionModule(8, i, getBit(bits, i))
    this.setFunctionModule(8, 7, getBit(bits, 6))
    this.setFunctionModule(8, 8, getBit(bits, 7))
    this.setFunctionModule(7, 8, getBit(bits, 8))
    for (let i = 9; i < 15; i++) this.setFunctionModule(14 - i, 8, getBit(bits, i))
    for (let i = 0; i < 8; i++) this.setFunctionModule(n - 1 - i, 8, getBit(bits, i))
    for (let i = 8; i < 15; i++) this.setFunctionModule(8, n - 15 + i, getBit(bits, i))
    this.setFunctionModule(8, n - 8, true) // 固定暗模块
  }
  QrCode.prototype.drawVersion = function () {
    let rem = this.version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25)
    const bits = (this.version << 12) | rem
    const n = this.size
    for (let i = 0; i < 18; i++) {
      const a = n - 11 + i % 3, b = Math.floor(i / 3)
      this.setFunctionModule(a, b, getBit(bits, i))
      this.setFunctionModule(b, a, getBit(bits, i))
    }
  }
  function getBit(x, i) { return ((x >>> i) & 1) !== 0 }

  QrCode.prototype.addEccAndInterleave = function (data) {
    const ver = this.version, ecl = this.ecl
    const numBlocks = NUM_ERROR_CORRECTION_BLOCKS[ecl][ver]
    const blockEccLen = ECC_CODEWORDS_PER_BLOCK[ecl][ver]
    const rawCodewords = Math.floor(getNumRawDataModules(ver) / 8)
    const numShortBlocks = numBlocks - rawCodewords % numBlocks
    const shortBlockLen = Math.floor(rawCodewords / numBlocks)
    const blocks = []
    const rsDiv = rsGenerator(blockEccLen)
    for (let i = 0, k = 0; i < numBlocks; i++) {
      const dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1))
      k += dat.length
      const ecc = rsDivEcc(dat, rsDiv)
      const short = i < numShortBlocks
      blocks.push({ data: dat, ecc: ecc, short: short })
    }
    // 数据区交织：循环到长块的数据长度（不是块总长度），否则会误把 ecc 提前塞进数据区
    const maxDataLen = shortBlockLen - blockEccLen + 1
    const result = []
    for (let i = 0; i < maxDataLen; i++) {
      for (let j = 0; j < blocks.length; j++) {
        const b = blocks[j]
        if (i < b.data.length) result.push(b.data[i])
      }
    }
    // 纠错区交织
    for (let i = 0; i < blockEccLen; i++)
      for (let j = 0; j < blocks.length; j++) result.push(blocks[j].ecc[i])
    return result
  }
  function rsDivEcc(data, divisor) {
    const res = new Uint8Array(data.length + divisor.length - 1)
    res.set(data)
    for (let i = 0; i < data.length; i++) {
      const coef = res[i]
      if (coef) for (let j = 0; j < divisor.length; j++) res[i + j] ^= gfMul(divisor[j], coef)
    }
    return res.slice(data.length)
  }

  QrCode.prototype.drawCodewords = function (data) {
    const n = this.size
    let i = 0
    for (let right = n - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5
      for (let vert = 0; vert < n; vert++) {
        for (let j = 0; j < 2; j++) {
          const x = right - j
          const upward = ((right + 1) & 2) === 0
          const y = upward ? n - 1 - vert : vert
          if (!this.isFunction[y][x] && i < data.length * 8) {
            this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7)) ? 1 : 0
            i++
          }
        }
      }
    }
  }
  QrCode.prototype.applyMask = function (mask) {
    const fn = MASKS[mask]
    const n = this.size
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++)
        if (!this.isFunction[y][x] && fn(x, y)) this.modules[y][x] ^= 1
  }
  QrCode.prototype.getPenalty = function () {
    const n = this.size
    let result = 0
    // N1: 同色连续 5+ 模块
    for (let y = 0; y < n; y++) {
      let runColor = 0, runX = 0
      for (let x = 0; x < n; x++) {
        const c = this.modules[y][x]
        if (c === runColor) { runX++; if (runX === 5) result += 3; else if (runX > 5) result++ }
        else { runColor = c; runX = 1 }
      }
    }
    for (let x = 0; x < n; x++) {
      let runColor = 0, runY = 0
      for (let y = 0; y < n; y++) {
        const c = this.modules[y][x]
        if (c === runColor) { runY++; if (runY === 5) result += 3; else if (runY > 5) result++ }
        else { runColor = c; runY = 1 }
      }
    }
    // N2: 2x2 同色块
    for (let y = 0; y < n - 1; y++)
      for (let x = 0; x < n - 1; x++) {
        const c = this.modules[y][x]
        if (c === this.modules[y][x + 1] && c === this.modules[y + 1][x] && c === this.modules[y + 1][x + 1]) result += 3
      }
    // N3: 1:1:3:1:1 模式
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n - 10; x++)
        if (this.modules[y][x] && !this.modules[y][x + 1] && this.modules[y][x + 2] && this.modules[y][x + 3] && this.modules[y][x + 4] && !this.modules[y][x + 5] && this.modules[y][x + 6] && !this.modules[y][x + 7] && !this.modules[y][x + 8] && !this.modules[y][x + 9] && !this.modules[y][x + 10]) result += 40
    for (let x = 0; x < n; x++)
      for (let y = 0; y < n - 10; y++)
        if (this.modules[y][x] && !this.modules[y + 1][x] && this.modules[y + 2][x] && this.modules[y + 3][x] && this.modules[y + 4][x] && !this.modules[y + 5][x] && this.modules[y + 6][x] && !this.modules[y + 7][x] && !this.modules[y + 8][x] && !this.modules[y + 9][x] && !this.modules[y + 10][x]) result += 40
    // N4: 深色模块占比偏离 50%
    let dark = 0
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (this.modules[y][x]) dark++
    const total = n * n
    const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1
    result += k * 10
    return result
  }

  /**
   * 生成二维码。
   * @param {string} text 要编码的文本（标准 URL）
   * @param {string} ecl 纠错级别 'L'|'M'|'Q'|'H'（默认 M）
   * @param {number} [forceMask] 可选：强制使用 0-7 掩码（仅用于自测；默认是自动选最优）
   * @returns {{size:number, modules:Uint8Array[]}} size 为模块边长，modules[y][x] 为 1 表示深色
   */
  function encode(text, ecl, forceMask) {
    ecl = ecl || 'M'
    if (!ECC_CODEWORDS_PER_BLOCK[ecl]) throw new Error('不支持的纠错级别: ' + ecl)
    const bytes = toUtf8Bytes(String(text))
    // 选最小可容纳的版本：byte 模式位数 = 4(模式) + 8/16(字符计数) + 8*字节数
    let version = 0
    for (let v = 1; v <= 40; v++) {
      const cci = v <= 9 ? 8 : 16
      const capacity = getNumDataCodewords(v, ecl) * 8
      if (4 + cci + bytes.length * 8 <= capacity) { version = v; break }
    }
    if (!version) throw new Error('内容过长，超出二维码容量')
    const bb = new BitBuffer()
    bb.appendBits(4, 4) // byte 模式指示符 0100
    bb.appendBits(bytes.length, version <= 9 ? 8 : 16)
    for (const b of bytes) bb.appendBits(b, 8)
    // 终止符 + 补齐到字节
    const dataCapacityBits = getNumDataCodewords(version, ecl) * 8
    bb.appendBits(0, Math.min(4, dataCapacityBits - bb.bits.length))
    bb.appendBits(0, (8 - bb.bits.length % 8) % 8)
    // 交替填充字节 0xEC 0x11
    const data = []
    for (let i = 0; i < bb.bits.length; i += 8) {
      let byte = 0
      for (let j = 0; j < 8; j++) byte = (byte << 1) | bb.bits[i + j]
      data.push(byte)
    }
    for (let pad = 0xec; data.length < getNumDataCodewords(version, ecl); pad ^= 0xec ^ 0x11) data.push(pad)
    const qr = new QrCode(version, ecl, data)
    if (typeof forceMask === 'number' && forceMask >= 0 && forceMask < 8 && forceMask !== qr.mask) {
      qr.applyMask(qr.mask)   // 撤销构造函数选中的掩码
      qr.applyMask(forceMask) // 应用指定掩码
      qr.drawFormatBits(forceMask)
      qr.mask = forceMask
    }
    return { size: qr.size, modules: qr.modules }
  }

  global.QrCode = { encode: encode }
})(typeof window !== 'undefined' ? window : globalThis)
