# booksource-hub

Legado（阅读3.0）书源 / 订阅源 / 替换规则的采集、治理、测活与推送服务。纯 Node、零 npm 依赖，Docker 部署。

> 当前进度：**P0~P5 全部落地**。P2 测活已按社区/官方源码调研修订；三类对象（书源/订阅源/替换规则）检测齐全；多渠道采集 + ETag/304 增量；发布稳定 URL 供手机 APP 订阅；定时调度可配。

## 能做什么（当前版本）

- 从活跃白名单上游（tickmao / aoaostar / liufuyou / Co1dN1ght / funread / feyakit…）增量采集三类对象；支持 GitHub raw / jsdelivr / GitHub API / Gitee API（base64，绕开被劫持的 raw 域名）。停更仓（ZGQ/Wenmoux）默认关闭。ETag/Last-Modified 条件请求吃 304 省配额。
- 统一解析多种 JSON 形态，归一为 legado 官方字段；按主键去重（启用 > 注释全 > 分组多 > 更新新）；sha256 增量 + raw 快照 + 采集前备份。
- **三类对象分层检测**：
  - 书源：搜索→书名含关键词校验→静态列表 zzzzz 探测（只标记不改状态）→可选全链路（详情/目录≥N章/正文≥M字）。
  - 订阅源：sortUrl 拆分→singleUrl→抓列表→ruleArticles/title/link/pubDate 校验→可选正文。
  - 替换规则：纯本地——正则编译、scope 作用域、样本回放（无样本仅语法校验）。
  - 状态 `ok/weak/blocked/dead/invalid/unsupported/js_error/needs_interaction`；瞬时失败按 1/6/24/72/168h 退避、不推翻已验证结论；DoH 只作 dead 复核佐证。
- **发布稳定 URL 供手机 APP 订阅**：产出 `sources.json`/`rss.json`/`rules.json` + `manifest.json`，每条书源 `lastUpdateTime` 随内容指纹递增触发 APP 自动拉取。
- **内网订阅定案（调研核实）**：手机 Legado APP 本身不拒绝内网地址（HTTP 明文全局放行、`isAbsUrl()` 只看协议头），同 WiFi 直接填 `http://<NAS_IP>:8736/publish/sources.json` 即可订阅；**legado-server 的 SSRF 防护拒绝内网目标**，故不走它订阅内网 hub 这条路（公网域名+反代后可选）。
- 定时调度（采集/测活/订阅测活/发布，错峰 + 失败退避），默认关闭，`data/config.json` 里 `scheduler.enabled=true` 打开。
- Web API + SSE 实时日志；数据原子写，断电不损坏。

## 快速开始

```bash
# 本地跑
node src/server/web.js          # 监听 8736

# 本地单测（离线）
node tests/run-tests.js

# Docker 部署（飞牛 NAS）
docker compose build
docker compose up -d
curl http://<NAS_IP>:8736/api/health
```

## 可视化管理台

浏览器打开 `http://<NAS_IP>:8736/` 进入管理台（零依赖纯前端，无需构建）：
- 总览：统计卡、快捷操作（采集/测活/发布）、分类分布。
- 书源：按类型（文本/有声/漫画/视频/文件）与标签（成人/女频/其它分组标签）分类筛选，搜索/状态过滤/分页，状态徽章。
- 订阅源 / 规则：列表、搜索、测活。
- 发布：一键生成订阅 URL。
- 设置：采集/测活/调度/推送/鉴权可视化配置，保存即热重载。
- 日志：SSE 实时日志。支持深浅主题。

> 书源类型对齐 legado 官方 `bookSourceType` 0文本/1音频/2图片(漫画)/3文件/4视频；成人/女性等由 `bookSourceGroup` 分组关键词归一为标签（audience=adult/female/general），类型与标签正交。数据模型已预留 `targetApp`/`rawFormat` 字段，为后续接入其它 app 的源铺路（本期不做各格式解析）。

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/stats` | 池子统计、状态/类型/受众/标签计数 |
| GET | `/api/pool?kind=sources&q=&type=&tag=&audience=&status=&limit=&offset=` | 查池子（书源支持分类过滤） |
| GET | `/api/config` | 读取当前配置（敏感项打码） |
| POST | `/api/config` | 保存配置补丁并热重载 |
| POST | `/api/collect` | 手动采集（可 `{ "upstreamId": "tickmao" }` 指定单个） |
| POST | `/api/check` | 手动测活书源（可 `{ "limit": 20 }` 或 `{ "id": "https://..." }` 限定范围） |
| POST | `/api/check/rss` | 测活订阅源（可 `{ "id" , "limit" }`） |
| POST | `/api/check/rules` | 检测替换规则（可传 `{ "sample": {bookName,origin,title,content} }` 做样本回放） |
| POST | `/api/publish` | 生成发布产物（返回各订阅 URL） |
| GET | `/api/logs?n=200&level=` | 运行日志 |
| GET | `/api/events` | SSE 实时日志 |
| GET | `/publish/sources.json` | 书源订阅 URL（手机 APP 网络导入/规则订阅） |
| GET | `/publish/rss.json` | 订阅源 URL |
| GET | `/publish/rules.json` | 替换规则 URL |
| GET | `/publish/manifest.json` | 发布清单（版本/sha256） |

## 手机 APP 如何订阅（内网直连，研究结论）

1. 手机与 NAS 同 WiFi，关闭 AP 隔离。
2. 阅读 APP → 书源管理 → 网络导入，填 `http://<NAS_IP>:8736/publish/sources.json`；
   或「订阅」页新增书源类型规则订阅，勾自动更新（APP 侧每天最多拉一次）。
3. 订阅源/规则同理填 `rss.json` / `rules.json`。
4. 内容更新后 `lastUpdateTime` 递增，APP 自动拉取；无需主动推送。
5. 若手机不同网段：用公网域名反代或 Tailscale/Cloudflare Tunnel 把 hub 暴露成可访问地址再订阅。

> legado-server 自身的订阅功能**不能**订阅内网 hub（SSRF 防护拒绝 192.168/10/127 段），这是服务端安全策略，非 APP 限制，本项目不改它。

## 配置

- `config/config.default.json`：默认配置（随镜像）。
- `data/config.json`：用户覆盖（挂载卷里，合并到默认）。
- `config/upstreams.json`：采集白名单，可编辑增删上游。
- `config/keywords.json`：测活关键词库（P2 起使用）。
- 敏感项走环境变量：`ADMIN_PASSWORD` / `LEGADO_PASSWORD` / `LEGADO_BASE_URL` / `HTTP_PROXY`。

## 数据目录（运行时生成）

```
data/
├── pool/      书源池（sources.json / subscriptions.json / rules.json + 备份）
├── raw/       上游原文快照
├── health/    测活证据 jsonl（P2 起）
├── publish/   发布产物（P4 起）
├── logs/
└── state.json 游标 / 水位 / 推送历史
```

## 设计背景

测活判据、去重策略、发布范式来自对 legado 生态的深度调研，见实施方案与深挖笔记（本地文档）。核心原则：低频串行、防风控、分层状态、不把「测不了」误判成「源死了」。

## License

GPL-3.0-or-later
