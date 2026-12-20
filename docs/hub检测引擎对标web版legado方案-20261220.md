# hub 检测引擎对标 web 版 legado 方案

> 日期：2026-12-20
> 目标：让 hub 自己的书源检测能力接近 web 版 legado（legado-server），不改变"采集→检测→订阅"的项目定位。
> 结论先行：**做，但分阶段做；先补"JS 规则真执行"这一层，用黄金样本对拍验证收益，再决定是否扩大。**

---

## 一、为什么要做（问题与根因）

hub 的定位是采集书源→检测书源→提供订阅，检测是核心职责。但现状是 web 版 legado 比 hub 测得准，这个定位是错位的。

**差距不是 bug，是代际差：** hub 的检测引擎是"务实子集"（`src/core/ruleEngine.js:2-5` 明确写了"目标不是 100% 复刻 legado"）——

| 能力 | hub 现状 | web 版 legado |
|---|---|---|
| 搜索规则 | 发真请求 + CSS/JSONPath 粗解析 | 真规则引擎（Rhino + jsoup） |
| JS 规则（@js:/<js>/java.*） | ❌ 不执行，判 unsupported/js_error 或域名兜底 | ✅ 完整执行 |
| jsLib 共享函数 | ❌ 不支持 | ✅ 注入全局作用域 |
| 详情/目录/正文 | 默认不测（depth=search） | ✅ 全链路 |
| 发现规则 | ❌ 从不实测 | ✅ |
| 登录/WebView | 只能判 needs_interaction | 部分支持 |

**根因已被数据锁定：** 我们自己的影子验证（`docs/JS影子验证581条结果-20261220.md`）跑 142 条纯 JS 源，**120 条（85%）连 searchUrl 都还原不出来**，救活 ok=0。失败原因很明确——书源 JS 依赖 `java.ajax`、`java.jsLib`、`cookie`、缓存这些 Legado 专属运行环境，我们 Node 沙箱的垫片覆盖不了。

**生产现状数字（2026-12-20 实测）：**
- 池内 6310 条源，**searchUrl 纯 JS 654 条**（搜索入口就靠 JS，引擎完全跑不了）
- 明确因能力不足判"测不了"的 **396 条**（unsupported 117 + js_error 81 + needs_interaction 198）

**一句话：补齐 JS 真执行环境，是唯一能显著提升检测水平的方向；其它小修小补（flaky 复检、正文质量判据）收益有限。**

---

## 二、做什么（范围界定）

**核心：在 hub 内建一层"Legado JS 规则真执行环境"，让原本判 unsupported/js_error 的源能真正跑规则、得出结论。**

分两部分：

### A. JS 执行环境（主要工作量）
在 Node.js 里重建 Legado 的 JS 语义，让书源里 `@js:`/`<js>` 脚本能跑通：
- `java.*` 桥接（ajax/get/post/connect + 编码/加密/cookie/cache 工具）
- `jsLib` 注入与共享
- `source/cookie/cache` 全局对象
- Rhino 完成值语义（脚本最后一条语句的值=返回值）
- 模板语法（`@js:`/`<js>`/`{{}}`/`@get:`/`$n`/`##`）

### B. 检测判据（次要工作量，可抄现成的）
从 `WinsPan/reader-source-hub` 抄成熟的判据（详见旧资料 `docs/GitHub外部项目资料-测活与检测-20261220.md`）：
- 正文质量、目录质量、搜索相关性（`relevantHit`）
- flaky 复检（仅网络类失败隔 3 秒复检一次）
- 三章正文抽样互斥、发布安全门

**明确不做：**
- 不用 JVM/Robolectric/Android SDK（重、GPL、WebView 测不了）
- 不整体集成 legado-reader（见第四节风险）
- 不追求 100% 等价（WebView/验证码源无头环境做不到，判 UNCHECKABLE）

---

## 三、技术路线（怎么建）

### 3.1 关键决策：借鉴 legado-reader 的实现，自己重写，不整体集成

调研找到一个现成的纯 Node 轮子 `zuomeizuoyang/legado-reader`（MIT），它恰好解决了我们影子验证失败的所有根因：
- `java.ajax()` 同步网络调用（Atomics 阻塞桥）——我们两阶段重放覆盖不了链式 ajax
- jsLib 注入（`buildCandidates(code, ctx.source.jsLib)`）
- Rhino 完成值语义模拟（四种包装）
- jsdom 包装 jsoup、iconv 解码、完整 java.* 桥

**但深挖结论（三路调研交叉验证）：它是一次性上传、2 star、0 issue、0 实质 fork、零测试，无任何外部验证。** 且安全模型跟 hub 冲突——它的 java.ajax 放开真网络 + 只校验首跳 SSRF，会突破 hub 现有的限速与逐跳 SSRF 防线。

**所以：把它的机制当参考实现，逐段评估后重写进 hub 的 `shadowJs.js` 体系，保留 hub 的 net 层限速 + 逐跳 SSRF 防护 + "求值不了标 uncheckable 绝不误判死源"的语义。**

### 3.2 落点：从 shadowJs.js 升级，不动主判定入口

hub 已有 `src/core/shadowJs.js`（影子验证，默认关、只记不判）和 `sandbox/sand.js`（子进程沙箱），这是天然的接入点。改造路径：

1. **保留双模式**：影子模式（只记不判，安全）和正式模式（写 health，需验证通过后开启）用开关隔离，配置 `cfg.jsEngine.mode = shadow|official|off`。
2. **替换执行内核**：把 `shadowJs.js` 的两阶段 ajax 重放，换成 legado-reader 式的同步桥 + 完整 java.* 桥 + jsLib 注入。
3. **网络走 hub 现有 net 层**：`java.ajax` 不自己发请求，而是回调 hub 的 `net.fetchWithTimeout`（带 SSRF 逐跳复检 + 限速 + 代理），通过 Atomics/SAB 桥把异步变同步。这样既拿到真 JS 能力，又不破坏安全防线。
4. **补规则解析**：`ruleEngine.js` 补 `@js:`/`<js>`/`{{}}`/`@get:`/`$n`/`##` 模板语法和 jsLib 加载。

### 3.3 API 实现清单（一手源码核对，见方言调研）

**A 档（纯计算，先做，覆盖大部分）**：md5Encode/md5Encode16（16位=md5[8,24)）、encodeURI（Java URLEncoder 语义，空格→+）、base64*/hex*/strToBytes/bytesToStr、timeFormat/htmlFormat/toURL、java.getString/getStringList/getElement/getElements、source.get/put、cache.get/put、CryptoJS、jsLib 注入共享。

**B 档（真网络+状态，第二批）**：java.ajax/get/post/head/connect/ajaxAll、cookie.*、URL Option（method/headers/body/charset/retry/timeout/js/bodyJs）、StrResponse.callTime 错误码、Set-Cookie 合并。

**C 档（无头做不到，只 stub）**：webView*/startBrowser*/getVerificationCode/openUrl/showBrowser/openVideoPlayer —— 含这些的源输出 UNCHECKABLE 而非 FAILED。

**注意几个易错点（方言调研纠正）**：
- 没有 `item`/`sookie`/`java.md5`/`java.time`/`java.base64`/`source.getUrl()` 这些名字，别实现错。
- Java String 包装边界：`typeof chapter.title === "object"`、`===` 失效，Node 里直接给原生 string 会有行为差异，需垫片。
- jsLib 共享 scope 按 `md5(jsLib文本)` 缓存，不是按源。

---

## 四、风险与应对

| 风险 | 说明 | 应对 |
|---|---|---|
| **沙箱安全** | 书源 JS 是任意代码，vm 不是安全边界，能顺着 `.constructor` 逃到宿主 | 复用 legado-reader 的四层加固（剪原型链/禁 eval/屏蔽宿主能力/独立线程），且网络强制走 hub net 层 |
| **SSRF 绕过** | legado-reader 的 java.ajax 只校验首跳，302 到内网可被绕过 | 我们的桥必须逐跳复检（hub 现有 net 层已做），杜绝首跳校验 |
| **误判** | 新引擎跑不通就判死源，会误伤 | 严格沿用"求值不了=uncheckable，绝不判死"；正式模式必须在黄金样本集验证误伤=0 后才开 |
| **无外部验证的轮子** | legado-reader 零测试零用户 | 只借鉴机制，自己写测试；不直接依赖它的 npm 包 |
| **WebView/验证码天花板** | 无头环境做不到，这类源测不了 | 判 UNCHECKABLE，不算入可用性统计；按用户拍板这类源本就当坏源剔除 |
| **Node 版本** | legado-reader 用实验性 --experimental-permission，跨版本不稳 | 不依赖实验特性，用 worker + 硬超时 terminate 即可 |

---

## 五、工作量与分期

| 阶段 | 内容 | 估算 | 产出 |
|---|---|---|---|
| **P0 黄金样本集** | 从已测源里挑 100 条（手机判 ok/FAILED 各 50），固定下来做对拍基准 | 0.5 天 | 黄金样本 JSONL |
| **P1 影子模式改造** | 把 shadowJs 执行内核换成真 JS 环境（A 档 + java.ajax），影子模式只记不判 | 2-3 天 | 升级后的 shadowJs.js + 测试 |
| **P2 对拍验证** | P1 跑黄金样本，看 JS 还原成功率、跟手机一致率、误伤率 | 0.5 天 | 对拍报告 |
| **P3 正式模式（条件性）** | 仅当 P2 一致率≥80% 且误伤=0，开正式模式写 health；否则停在影子 | 1 天 | 开关 + 门禁 |
| **P4 判据增强** | 抄 reader-source-hub 的 flaky 复检/正文质量/发布安全门 | 1-2 天 | checker 增强 |

**总估算：5-8 天**（P3 是条件性的，可能不做）。

---

## 六、验证方法（关键闸门）

**黄金样本对拍**是判断成败的唯一标准，沿用之前闸门实验的方法：

1. 用手机已判结论的源（ok/FAILED）做基准。
2. 新引擎跑同一批，算三个数：
   - **JS 还原成功率**（原来 142 条纯 JS 只还原 22 条，目标提升到 ≥80%）
   - **与手机一致率**（目标 ≥80%，legado-server 是 86-90%）
   - **误伤率**（原本 ok 被判死，必须 = 0）
3. **只有一致率达标且误伤=0，才开正式模式**；否则停在影子模式，继续调语义。

---

## 七、待你拍板的点

1. **是否同意分阶段做**（先 P0-P2 影子验证，达标再 P3 正式）？还是一步到位直接切正式判定？
2. **P4 判据增强**（flaky 复检/正文质量/发布安全门）是否这次一起做，还是单独排期？
3. **黄金样本集**：用现有手机测过的源（379 坏标 + 110 保护期 ok）里挑，够不够代表性？还是要你再测一批专门的样本？
