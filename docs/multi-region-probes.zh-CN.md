# 多区域探测（国内 + 海外）

本文描述 Uptimer 的多区域探测实现：**Cloudflare D1 是唯一权威库**，国内与海外探针只负责观测和上报。

## 1. 结构

```text
中国大陆定时器 (1 min)
  -> EdgeOne Edge Function（中国大陆边缘节点）
     -> GET  /api/v1/probe/config
     -> 直接探测目标站点
     -> POST /api/v1/probe/ingest

Cloudflare Cron (1 min)
  -> Worker 调度器（TCP / 心跳 / worker 模式监控）
  -> 海外探针（默认）：Worker 直连探测，不经过 Durable Object
  -> 7 个独立 Durable Object 地区探针（按监控勾选，未勾选不唤醒）
     -> APAC Northeast / APAC Southeast
     -> Western Europe / Eastern Europe
     -> North America East / North America West
     -> Oceania

所有地区 -> D1（check_results / monitor_probe_state / monitor_state）
         -> 公共状态快照 -> 状态页
         -> Webhook / 后续 Resend
```

关键点：

- 国内探测由 EdgeOne 边缘节点发起，不是由一台服务器转发后再探测。
- Edge Functions 在离调用方最近的边缘节点执行，因此**触发源必须在国内**；需要固定城市时改用 EdgeOne Cloud Functions 并设置 `mainlandRegions`。
- Durable Object 的 `locationHint` 只是尽力而为且仅首次创建生效，不能当作“固定城市探针”。

## 2. 数据模型

| 表                    | 作用                                                              |
| --------------------- | ----------------------------------------------------------------- |
| `probes`              | 探针注册：id、kind、scope、region、token 哈希、是否必需、配置版本 |
| `probe_batches`       | 批次幂等：同一 `(probe_id, batch_id)` 只处理一次                  |
| `monitor_probe_state` | 每个探针各自的连续失败/成功计数与状态                             |
| `probe_check_results` | 每个探针的原始观测明细（区域维度）                                |
| `check_results`       | **聚合时间线**：每个监控每次评估一行，历史查询无需按探针过滤      |
| `monitors.probe_mode` | `worker`（现有 Cron）或 `multi_region`（探针上报）                |

HTTP 监控默认使用 `multi_region`，由**选中的探针**提供观测：中国大陆由 EdgeOne 探测；海外默认由「海外」探针（`worker-overseas`）探测——它在每分钟 Cron 中由 Worker 直接发起检查，不经过 Durable Object，不消耗 DO 时长。每个监控用 `probe_ids`（JSON 数组）选择探测位置：新建与现有监控默认「海外 + 国内」两个；七个 Durable Object 地区探针保持启用，可在新建/编辑监控时按监控勾选（勾选后按需唤醒、空闲休眠）。TCP 监控仍默认走 Worker，可在管理端显式切换。`probe_ids` 缺失或损坏时回退为“全部启用探针”，避免监控静默失联。

## 3. 状态聚合策略

1. 每个探针先跑自己的状态机（阈值来自 `settings.state_failures_to_down_from_up` / `state_successes_to_up_from_down`），并做乱序保护。
2. 聚合到 `monitor_state`：
   - `paused` / `maintenance` 不被探针覆盖。
   - 3 个必需探针出现新鲜 `down` 即确认全局 `down`；必需探针少于 3 个时，要求全部 `down`。
   - 未达到故障阈值时，任一必需探针新鲜 `up` 即保持全局 `up`。
   - 所有必需探针都有新鲜结果但没有 `up` 且未达到故障阈值时，沿用之前的 `down`，否则为 `unknown`。
   - 必需探针缺失或结果过期时，保持既有 `up` / `down`；没有既有状态时为 `unknown`。
3. 结果新鲜度：`max(3 × interval_sec, 300s)`，上限 3600s。
4. 只有全局状态变化才写 `outages` 并触发通知；区域级故障不直接告警。

## 3.1 历史数据口径

国内与海外的结果**不会混在同一张历史表里**：

- `check_results` 只写聚合后的那条结果（状态、延迟、错误都来自最新区域观测）。因此首页、状态页、每日汇总(`monitor_daily_rollups`)、管理端分析、CSV 导出全部保持单一序列，不需要改任何查询。
- `probe_check_results` 保存每个探针的原始结果，供后续做按区域的历史曲线。
- 区域级状态机仍在 `monitor_probe_state`，用来看某个探针是否正常上报。

## 4. 探针 API

所有探针接口使用**探针 token**（`Authorization: Bearer upt_probe_...`），不能使用管理员 token。

### `GET /api/v1/probe/config`

返回该探针可见的 `probe_mode = 'multi_region'` 且启用的监控。`kind = 'edgeone'` 只返回 HTTP 监控（边缘函数没有原始 TCP socket）。

响应包含 `config_revision`（`config_version:max(updated_at)`），探针可据此判断配置是否变化。

### `POST /api/v1/probe/ingest`

```json
{
  "probe_id": "edgeone-cn-gz",
  "batch_id": "edgeone-cn-gz-6f1c...",
  "sent_at": 1800000000,
  "results": [
    {
      "monitor_id": 1,
      "checked_at": 1800000000,
      "status": "up",
      "latency_ms": 123,
      "http_status": 200,
      "error": null,
      "attempts": 1
    }
  ]
}
```

约束：

- 单批最多 64 条，请求体上限 256 KiB。
- `checked_at` 超过当前时间 +5 分钟或早于 1 小时会被拒绝。
- 同一 `batch_id` 重试返回 `duplicate: true`，不会重复计数；若上报处理失败，请使用新的 `batch_id` 重报。
- 不在 `multi_region` 模式或不属于该探针的监控会被计入 `rejected`。

## 5. 管理端

页面：`/admin/probes`（管理后台头部入口），可以创建探针、启停、切换必需标记、轮换 token、递增配置版本、删除，并把监控在 `worker` 与 `multi_region` 之间切换。

探针页面显示健康状态和最近心跳，并允许配置 `offline_after_sec`（默认 900 秒，范围 60–86400 秒）。新建或重新启用后，在该时限内等待首次心跳。健康检查由每分钟调度触发；停用探针不会告警。EdgeOne 获取配置、探针上报结果及空闲的海外分片运行都会更新心跳。

分析页选择监控和时间范围后，可查看每个探针的平均延迟或探测成功率，以及成功、失败和未知的检查次数。成功率按 `up / (up + down)` 计算，不含未知结果；无数据的时间桶不会被连线。原始探针记录的保留时间由 `retention_check_results_days` 控制。

探针离线或恢复时分别产生 `probe.offline` 和 `probe.online` 通知，不改变监控目标本身的状态。默认接收全部事件的 Webhook 或 Telegram 渠道会收到通知；使用 `enabled_events` 白名单时需明确选择这两个事件。失败投递至少间隔 120 秒重试，事件最多重试 24 小时；网络中断或处理进程异常时可能出现重复通知，应按 `event_id` 去重。

管理端 API（需要脚本化时）：

| 方法     | 路径                                    | 说明                         |
| -------- | --------------------------------------- | ---------------------------- |
| `GET`    | `/api/v1/admin/probes`                  | 探针列表与最近上报时间       |
| `POST`   | `/api/v1/admin/probes`                  | 创建探针，返回一次性 token   |
| `PATCH`  | `/api/v1/admin/probes/:id`              | 改名、启停、离线阈值、region |
| `POST`   | `/api/v1/admin/probes/:id/rotate-token` | 轮换 token                   |
| `POST`   | `/api/v1/admin/probes/:id/bump-config`  | 递增配置版本                 |
| `DELETE` | `/api/v1/admin/probes/:id`              | 删除探针及其区域状态         |

监控切换：`PATCH /api/v1/admin/monitors/:id`，body `{ "probe_mode": "multi_region" }`；探测位置选择：`{ "probe_ids": ["worker-overseas", "edgeone-cn", "cf-do-weur"] }`（至少一个，必须是已注册探针）。

## 6. 部署步骤

1. 应用迁移：

```bash
cd apps/worker
pnpm migrate:local   # 本地
# 生产：wrangler d1 migrations apply uptimer --remote
```

2. 确认中国大陆探针 `edgeone-cn` 已注册，类型 `edgeone`、Scope `domestic`、Region `cn`，并保持 EdgeOne 定时触发。
3. 部署 `probes/edgeone`，确保生产环境变量与触发器正常。
4. 海外探测默认由「海外」探针（`worker-overseas`）随每分钟 Cron 直连执行，无需额外部署。七个 DO 地区探针保持注册：在监控表单里勾选对应区域即为该监控启用（启用后按需唤醒：只有到期检查才唤醒分片，空闲分片休眠；`UPTIMER_DO_PROBES = "1"`、`UPTIMER_DO_SHARD_COUNT = "3"`，`UPTIMER_DO_DISPATCH_DUE_ONLY = "0"` 可回退到全量唤醒）。已暂停（`paused`）的监控不会被探测：分片调度与探针配置端点都会将其过滤。
5. 七个海外地区分别使用独立的稳定 DO 名称和 `locationHint`：`apac-ne`、`apac-se`、`weur`、`eeur`、`enam`、`wnam`、`oc`（在监控表单中按监控勾选）。首次创建时确定放置位置。
6. HTTP 监控默认进入 `probe_mode = "multi_region"`，由选中的探针按监控自身的检查间隔独立探测（默认：海外 + 国内）。

## 7. 运维注意

- 探针 token 只存 SHA-256，丢失后只能轮换。
- `GET /probe/config` 会返回监控的自定义 Headers/Body，务必只走 HTTPS，且不要把探针 token 放进前端或日志。
- 公共状态页快照在全局状态变化后通过 guard version 失效，由下一次 Cron（≤60 秒）重建。
- `probe_batches` 每个探针每 5 分钟约新增 1 行，可按需定期清理。
- 探针健康事件按检查结果保留天数清理；超过 24 小时仍未送达的事件不会继续重试。
- 每次检查在单个地区、单个间隔内只尝试一次：失败（含 HTTP 状态不符、网络错误、超时）不再自动重试，由监控自身的连续失败阈值判定故障，避免慢目标或常故障目标反复放大探测时长（也避免“访问即触发任务”的 URL 被重复调用）。
- 免费 Worker 的 CPU 预算约束仍然适用；探针上报路径没有引入大规模快照计算。

## 8. 已完成与后续

已完成：EdgeOne 中国大陆探针、Worker 海外直连探针（默认启用）、七个海外 Durable Object 地区探针（默认停用，可启用）、独立区域状态机、结果聚合、区域历史曲线、探针离线与恢复告警，以及管理端探针页面。

Cloudflare 的 `locationHint` 是尽力而为的地区放置建议，不保证具体城市；每个地区使用不同的 DO 名称，避免多个地区复用同一个已创建实例。Cloudflare 当前不会在南美、非洲和中东提示区域内创建 DO，这些 hint 会落到附近已支持地区，因此暂不将它们标记为当地探针。
