# booksource-hub

Legado（阅读3.0）书源 / 订阅源 / 替换规则的采集、治理、测活与推送服务。纯 Node、零 npm 依赖，Docker 部署。

> 当前进度：**P0 骨架 + P1 采集解析去重 + P2 分层测活 + Gitee API 取源**。推送 legado（P3）、发布订阅（P4）、定时加固（P5）按实施方案后续迭代。

## 能做什么（当前版本）

- 从白名单上游（tickmao / feyakit / Co1dN1ght 等公开合集）增量采集书源、RSS 订阅源；支持 **Gitee API 取源**（绕开 raw.giteeusercontent.com 被劫持到百度 IP 的坑）。
- 统一解析多种 JSON 形态（数组 / 包装对象 / 单对象 / JSONL），归一为 legado 官方字段。
- 按 `bookSourceUrl` 去重，保留策略：启用 > 注释全 > 分组多 > 更新新。
- sha256 增量：上游内容没变就跳过；raw 快照落盘可追溯。
- **分层测活**：预检（DoH 二次确认域名真死）→ 搜索测活 → 反假活（冷门词/静态列表识别）→ 可选全链路（详情/目录/正文）。状态分 `ok/weak/blocked/dead/invalid/uncheckable`，把「测不了」单独归类，绝不误判成 dead。低频串行 + per-domain 限速 + 抖动防风控，版本指纹防旧结果覆盖。JS/Java 规则源标 uncheckable 交给后续引擎。
- Web API：健康检查、统计、书源池查询、手动采集、手动测活、日志 SSE。
- 数据原子写 + 采集前自动备份，断电不损坏。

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

## API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 健康检查 |
| GET | `/api/stats` | 池子统计、各健康状态计数 |
| GET | `/api/pool?kind=sources&q=&limit=&offset=` | 查书源池 |
| POST | `/api/collect` | 手动采集（可 `{ "upstreamId": "tickmao" }` 指定单个） |
| POST | `/api/check` | 手动测活（可 `{ "limit": 20 }` 或 `{ "id": "https://..." }` 限定范围） |
| GET | `/api/logs?n=200&level=` | 运行日志 |
| GET | `/api/events` | SSE 实时日志 |
| GET | `/publish/*` | 发布产物（P4 起有内容） |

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
