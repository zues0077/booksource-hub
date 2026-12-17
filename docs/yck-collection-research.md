# yck 源站采集调研报告（下一期实施依据）

> 调研时间 2026-12-17，实测确认。用户决定：yck 采集**单独放下一期**，本期（可视化管理台 + 全分类 + 放开类型）不接入。本报告存档供下期直接落地。

## 站点与域名（实测）
- 主站 `www.yckceo.com`：**已被墙，443 超时，不可用**。
- 当前主用：`https://www.yck2027.vip`（稳定快速）。
- 备用（failover）：`https://www.yck2026.fun`（同内容、同接口）。
- 防丢页：`https://yckceo.vip`，仓库 `github.com/mutouhk/yckceo` 只有静态发现页，非数据接口。
- 无官方 GitHub raw / jsdelivr 全量镜像；第三方备份（如 waitlvtill/yckceo-comic-sources）是 2026-08 快照，不可作实时源。

## 取数接口契约（实测）
- 基础：`https://www.yck2027.vip/<app>/<子页>/jsons?id=<id>`
- **批量语法只有 `-`**：`id=1-2-3` → 3 条；逗号不支持；无 `id=all`；无 id 参数返错误页。
- **不需要** Cookie / Referer / 特定 UA。
- 批量响应慢：20 条约 3.8s/322KB，50 条约 19.4s/1.55MB，100 条约 36.9s/1.9MB。建议每批 20~30、串行/低并发。
- 频率：40 次间隔 0.03s 全部 200，无明显限频；偶发超时是网络抖动。
- **`/d/` 临时短链几分钟就失效，绝不能存**（`/index/durl/add.html?data=<base64>` 生成，站内自己标注"临时数据不定时清理"）。
- 另可直接逐条取：`/yuedu/shuyuan/json/id/<id>.json`（正确 application/json）。

## 拿全量 id
- 列表页：`/<app>/<子页>/index.html?page=N`，N 递增。
- 正则：`/class="class_one"[^>]*name="ids\[\]"\s+value="(\d+)"/g`（id 在 checkbox 的 value）。
- 终止：HTML 里 `共有 (\d+) 条数据` 或"下一页"链接；id 全局去重。

## 各 app/子页端点与格式（实测）
| 端点 | 数据格式 | 归类 |
|---|---|---|
| `yuedu/shuyuan` | 标准 Legado BookSource，type 数字 0/2/3/4 | bookSource（再按 type 分文本/漫画/音频/视频） |
| `yuedu/rss` | RssSource 结构（sourceUrl/sortUrl/ruleArticles…） | rssSource（直接落库） |
| `yiciyuan/tuyuan` | 异次元图源，bookSourceType 是中文串"漫画"，字段不同 | 单独存"图源"，勿混入 bookSource |
| `qysg/tts` | `{name, html, login}`，html 是内嵌 JS 网页 | TTS 自定义类型，无对应 Legado 三类 |
| `qysg/shuyuan` | QRead JS 书源（html 完整 JS），无 bookSourceType | 单独归档或跳过 |
| `maofan/yuan` | 标准 Legado BookSource，多为 type=2 | bookSource |
| `legadotauri/shuyuan` | 书源仓库清单 JSON（含 sources[]） | 先展开 sources[] 再处理 |
| **replaceRule** | 该站**无此端点** | 无法从本站采，保留现有来源 |

## 条目数量级（实测"共有 X 条"）
- 书源 6075（61 页）、订阅 388（4 页）、图源 670（7 页）、TTS 3、Tauri 53、轻悦书源 166、猫番 76。
- 列表页约 78 次请求；批量拉数据按每批 20~30 计，全量书源约 100MB+、耗时十分钟计。
- 捷径：合集详情 `json/id/<id>.json` 一次可拿数百条（如 shuyuans/1366 → 854 条/8.5MB），但重复率高、需按 bookSourceUrl 去重，不作主路径。

## 下期接入方案（要点）
1. 目录表写成配置（上述端点），主域 yck2027.vip + 备域 yck2026.fun failover。
2. 翻页拿全 id → 每批 20~30 个 `-` 拼接 → jsons?id= → JSON.parse → 按主键去重。
3. 归类：书源/订阅进现有三类池；图源/TTS/QRead 用已预留的 `targetApp`/`rawFormat` 字段单独归档，不混入标准 Legado 池。
4. 多类型标注：`bookSourceType` 0文本/2漫画/3音频/4视频（注意本站"书源"分类里混有 2/3/4，需按 type 再分）。
5. 容错：主域失败切备域；单次批 ≤50；遇非 JSON（ThinkPHP 错误页）视为失败重试；存原始 `jsons?id=` URL，不存 d/ 短链。
6. 限速串行，复用本项目 net.js 的 rateLimit + 已实现的代理隧道（本期新增）。

> 与本期衔接：本期已放开 bookSourceType 0~4、新增 mediaType/tags/audience/targetApp/rawFormat 字段、实现零依赖代理 fetch——yck 采集可直接复用这些基础设施。
