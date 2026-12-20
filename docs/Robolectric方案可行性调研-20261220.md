# Robolectric 方案可行性 + 成本 + 收益调研报告（2026-12-20）

## 一、一句话结论

**技术上可行，但不该作为 hub 的主批量校验引擎。** 一手源码证明 Linux 容器里能用 Robolectric 跑真 Legado 校验链路，但它是 CI 抽样对拍工具，不是生产批量方案——重型环境（JDK17+Android SDK+Gradle）、WebView/登录测不了、无公开成功率、GPL-3.0、持续同步维护，五座大山。更划算的是复用已经在 120 上跑着的 legado-server 纯 JVM 规则引擎（RuleRunner/JsSandbox），Robolectric 退居"月度校准基准"。

## 二、背景：为什么查这个

hub 定位是"书源采集+治理+发布"，但实测发现 hub 判 ok 的源，手机一测就失效（10 条冲突全是服务端 ok、手机判失效）。根因是 hub 测活引擎太弱——不执行 JS、不跑 WebView，只能测"网址通不通"。用户期望 hub 检测水平"接近手机 legado"，遂调研把 legado 引擎搬到服务端的三条路线。

## 三、三条路线对比

| 路线 | 可行性 | 成本 | 能接近手机水平吗 | 定位 |
|---|---|---|---|---|
| A. Robolectric 跑真 Legado 引擎 | 中（技术可行、工程重） | 高 | 部分（WebView/登录不行） | CI 抽样对拍基准 |
| B. 扩展现有 legado-server 的 Rhino 引擎 | 高（已在跑） | 中低 | 大部分（声明式+纯JS源） | 主批量校验 |
| C. qread-server-enhanced 纯JVM移植 | 中高 | 中 | 大部分（非100%等价） | 备选/第二意见 |

## 四、路线 A：Robolectric 详析

### 4.1 一手证据（源码确凿）
- readori/readori-CheckSources 的做法：把 Robolectric JUnit 测试**注入 Legado 的 `:app` 单测源集**，复刻 `CheckSourceService.kt` 的 `checkSource/doCheckSource/checkBook` 流程，引擎调用全是未修改的 Legado 代码（WebBook.*Await、exploreKinds、CheckSource.checkSearch/checkDiscovery/checkInfo/checkCategory/checkContent 全开）。
- 测试配置：`@RunWith(RobolectricTestRunner::class)`、`@Config(sdk=[34])`、Gradle init 脚本加 `robolectric:4.14.1`、`includeAndroidResources=true`、`maxHeapSize=4g`、默认并发 8、单源 180s + 60s hard grace。
- 出处：`readori/readori-CheckSources/blob/main/legado_reference/LegadoLiveSourceCheckTest.kt`、`legado-live.init.gradle`、`run_legado_live_reference.py`。

### 4.2 关键定位（纠正）
readori 自己把这套 Robolectric 当**"真 Legado 引擎参照组"**——用于和它自己的 Python 验证器做 parity 对拍，**不是线上批量检查服务**。它的主验证器是 Python+Node/QuickJS。README 的 parity 目标 `relativeRate >= 95%` 是阈值不是实测成绩（GitHub Actions 公开运行 0 次）。

### 4.3 环境要求（源码确凿）
- JDK 17（API 34/35）/ JDK 21（API 36/37）；Java 17+ 需一批 `--add-opens`。
- Android SDK 编译阶段必需；运行时用 `android-all-instrumented` jar（Maven 懒加载，可预置本地目录）。
- Robolectric 最新 4.18.1（2026-11-18）；不需要 KVM/emulator（普通 JVM，Shadow 类模拟 framework）。
- 内存：社区实例 2000+ 用例在默认 512MB 堆 OOM，需 2g + `forkEvery`；readori 用 4g。

### 4.4 硬伤
- **WebView 测不了**：Robolectric 官方 issue #9738 维护者明确"WebViews are not supported"；`ShadowWebView.loadUrl()` 只记 URL，`evaluateJavascript()` 只存字符串不执行。依赖 WebView/登录/验证码的源结果失真（按超时失败）。
- **无公开成功率/耗时**：readori 没发布聚合数据；只能确认代码记录 `elapsedMs`。
- **GPL-3.0**：Legado 及移植代码 GPL，集成需评估合规。
- **维护重**：持续跟随 Legado 上游 Kotlin/AGP/JDK/SDK、Robolectric 兼容、资源合并、Android 单例竞态、失败分类（webview/android-resource/jvm-linkage/robolectric harnessSuspect）。

## 五、路线 B：复用现有 legado-server 引擎详析（推荐）

### 5.1 重大发现（源码确凿）
120 上跑着的 `ghcr.io/zues0077/legado-server`（实为 lukelzlz/legado-server 系）**不是空壳订阅服务，而是纯 JVM 规则引擎**：
- classpath 有 `rhino-1.8.0.jar`（JS 引擎）、`jsoup-1.18.3.jar`、`json-path-2.9.0.jar`；主类 `io.legado.server.ApplicationKt`（Kotlin+Ktor）。
- 核心实现：`RuleRunner.kt`（约 99KB，负责 search/details/chapters/content、CSS/JSONPath 规则、@js:/<js> 后置处理、java.* 桥）、`JsSandbox.kt`（约 61KB，Rhino `initSafeStandardObjects` + `ClassShutter{false}`，实现 java.ajax/get/post、base64/AES/MD5、book/source/cookie/chapter 桥）。
- 项目定位："彻底摆脱 Android 平台依赖，基于 Kotlin JVM + Ktor 的无头后端，深度兼容 Legado JSON 规则与 @js: 脚本"。
- 库内已有 1739 条源（hub 之前 push 的 filter.json）。

### 5.2 已有接口（本次实测）
- `POST /api/auth/login`（两步：拿 csrfToken + cookie）→ `/api/sources` 列出 1739 条源。
- `POST /api/sources/health-check` body `{ids,timeoutMs}` → 返回 `{ok,statusCode,latencyMs,statusCategory}`。**注意：这个接口只做网络探测，不跑完整规则**（实测 301 就算 valid）。
- `POST /api/sources/{id}/validate` → 只校验书源 JSON 语法（`{valid,errors,warnings}`），不测可用性。
- 前端还有 `login-check`、`login-action`、`browser/cookies` —— 带登录态/浏览器会话能力。
- **结论**：引擎能力在（RuleRunner/JsSandbox），但缺一个"跑完整搜索规则判可用性"的批量校验 API。补这个 API 是主工作量。

### 5.3 覆盖率与工作量
- 对声明式 JSON 源 + 纯 JS 源（mainJs）覆盖率高；对 WebView/登录/Android 特有 API/重型加密库覆盖不全（README 自己也承认"规则实际 HTTP 执行、Android 规则分析器移植仍需在 server-core 完成"）。
- 工作量：扩展现有 RuleRunner/JsSandbox 的桥接 API + 补校验 API，中低；要求 100% 等价则是高风险重写。

## 六、路线 C：qread-server-enhanced 详析（备选）

### 6.1 一手证据（README自述+源码确凿）
- 从 Legado 系逐函数移植 `AnalyzeRule/AnalyzeUrl/AnalyzeByJSoup/AnalyzeByXPath/AnalyzeByJSonPath/JsExtensions` 到纯 JVM Kotlin（Solon 框架，JDK21，jsoup1.23.2/okhttp5.5.1/Rhino1.9.2/json-path3.0.0）。不依赖 Android SDK/Robolectric。
- 测试：58 套件/210 用例；有真源抽测 `RealSourceLiveSmokeTest`。
- 真源实测 CSV（100 条）：**26 PASS / 71 FAIL / 3 SKIP**；PASS 耗时 1.06s–34s，均值约 7.4s，中位约 3.6s。
- GPL-3.0（引擎移植自 GPL 的 legado 系）。

### 6.2 判断
- 71% FAIL 说明真引擎一测，大部分源确实失效——与手机实测（239 坏源/339 已测，约 70% 失效）吻合。**引擎升级的价值是"识破假阳性"，不是"救活源"**。
- 比 Robolectric 轻、可控；但不是 100% Legado 等价，靠持续对齐测试保证。

## 七、成本对比

| 项 | A. Robolectric | B. 扩展 legado-server | C. qread 移植 |
|---|---|---|---|
| 搭环境 | 复刻最小可跑 1–3 天；产品化 1–2 周 | 0（已在跑） | 部署+对齐 3–7 天 |
| 硬件 | 2–4 vCPU / 4–8GB（4g heap） | 复用现有容器（15GiB 可见） | 独立容器，4–8GB |
| WebView/登录 | 测不了 | 测不了 | 测不了 |
| 持续维护 | 高（跟上游 Kotlin/SDK/Robolectric） | 中（跟 legado-server 上游） | 中高（自己维护移植） |
| 合规 | GPL-3.0 | GPL-3.0 | GPL-3.0 |
| 依赖手机在线 | 否 | 否 | 否 |

## 八、收益分析（用生产真实数据）

### 8.1 分母（2026-12-20 生产池）
- 池子 6310 条：weak 1874 / blocked 2360 / dead 984 / invalid 396 / ok 270 / needs_interaction 200 / unsupported 145 / js_error 81。
- **searchUrl 含 JS 的 654 条** ← 引擎能力的目标（我们引擎跑不了 JS）。
- webView/webJs 仅 2 条（这层几乎不用考虑）；带 login 945 条（按用户拍板一律当坏源，不投入维护）。
- 手机已测 339 条（5.4%）：239 标坏源 + 100 回填 ok。

### 8.2 引擎升级的真实收益
1. **识破假阳性**：服务端判 ok/weak 但手机判失效的 10 条（本次实测）——这是 hub 公信力受损的直接证据。引擎升级能把这类揪出来。
2. **覆盖 654 条 JS 源**：目前这些多数是 unsupported/js_error，靠弱引擎兜底；真引擎能给确定结论。
3. **不依赖手机**：摆脱"手机息屏就被杀、人不在家就测不了"的约束。

### 8.3 反证（诚实提醒）
我们之前 Node 影子验证 142 条纯 JS，救活 ok=0、weak=15——轻量垫片路线几乎无用。这提示：**引擎能力不是"有 JS 执行就行"，得是真 Legado 语义**。Robolectric/qread/legado-server 的 RuleRunner 是真语义，与 Node 垫片不同，但收益率仍需实测校准，不能预设。

## 九、风险
1. **GPL-3.0 合规**：三条路线都涉及 GPL 代码，若 hub 商用/闭源需评估。自用内部工具风险低。
2. **WebView/登录永久盲区**：三条路线都测不了，这部分只能靠手机/模拟器。池里仅 2 条 webView，影响小。
3. **误判分类**：harness 自身问题（资源缺失/JVM linkage）可能被当源失效，需失败分类护栏。
4. **维护断档**：跟上游同步是长期成本，上游一变就要对齐。

## 十、建议与下一步

**主路线：路线 B（扩展 legado-server 引擎）+ 手机权威判定兜底；Robolectric 退居抽样对拍。**

1. **先验证 legado-server 引擎的真实能力**：构造一个"跑完整搜索规则"的校验 API 原型，拿 10 条已知结论的源（手机测过 ok/FAIL 各若干）对拍，看它和手机一致率。这是投入前的关键闸门——一致率高才值得扩展。
2. **一致率高 → 扩展成批量校验 API**，hub 定时调用，把结论作为权威判定落库。
3. **一致率低 → 考虑路线 C（qread）或维持手机兜底**，Robolectric 仅做月度抽样校准。
4. **无论哪条，需登录/WebView 的源维持当坏源**（用户已拍板不投入维护）。

**不建议**：直接上 Robolectric 做 6000 条主批量校验（投入产出差、维护重、WebView 盲区）。

## 十一、闸门实验实测（2026-12-20，本报告新增）

### 11.1 方法
用 legado-server 现成的 `POST /api/search`（body `{keyword,sourceIds,groups}`，走 RuleRunner+JsSandbox 真引擎跑搜索规则），拿手机已判过结论的源对拍。关键词"小说"。

### 11.2 结果
- 7 条对称性样本（6 FAILED + 1 PASSED）：一致 6/7 = **86%**。
- 10 条手机判坏源（在 legado-server 库内的交集）复测：引擎确认失效 9/10 = **90%**，1 条（fbook.net）引擎能搜到。
- fbook.net 深挖：普通 HTML 源（`searchKey={{key}}`），引擎"小说"3 条、"重生"7 条稳定命中 → 手机的"搜索失效"是偶发抖动误判。

### 11.3 结论
1. **引擎一致率 86-90%，够格当第二意见**：legado-server 的纯 JVM 引擎跑搜索规则，结论与手机高度一致，值得扩展为 hub 的批量校验能力。
2. **引擎能揪出手机的偶发误判**：fbook.net 案例说明手机单轮校验会抖，引擎复测能纠错——这是"手机权威判定"之外的增量价值，两者互补。
3. **样本限制**：legado-server 库是 1739 条旧快照，与手机测的 239 条坏源交集仅 10 条，样本偏小；正式投入前应用更大样本（把待测源先 push 进 legado-server 库）再验证一次。
4. **主工作量明确**：不是搭引擎（已在跑），而是给 legado-server 加一个"批量跑搜索规则、返回 ok/失效"的校验 API（现成 `/api/search` 已能返回命中数，包一层即可）。

### 11.4 修订后的建议
- **做**：扩展 legado-server 的校验 API + hub 定时调用，作为主批量校验；继续保留手机回传作为权威兜底与纠错。
- **不做**：Robolectric 主批量（保持抽样对拍定位）。
- **注意**：正式前用更大样本复核一致率；需登录/WebView 源仍按用户拍板当坏源。
