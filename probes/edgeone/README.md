# Uptimer 国内 EdgeOne 探针

这是 Uptimer 的独立 EdgeOne Makers 部署项目。HTTP 请求由中国大陆 EdgeOne 边缘节点直接发出，检测结果通过 Uptimer Worker 的探针 API 写入 Cloudflare D1。此目录不需要构建整个 Uptimer 前端或 Worker。

## 当前生产部署

| 项目 | 配置 |
| --- | --- |
| 腾讯云连接 | TencentChina（国内版） |
| Makers 项目 | `uptimer-cn-probe-mainland` |
| Project ID | `makers-mf6mwjkfi5ro` |
| 加速区域 | 中国大陆 |
| 部署方式 | Upload（直接上传构建包） |
| 根目录 | 空（上传包根目录即项目根目录） |
| 输出目录 | `dist` |
| 构建命令 | `npm run build` |
| 安装命令 | `true` |
| 生产域名 | `https://uptimer-cn-probe-mainland.zetx.tech` |
| CNAME | `uptimer-cn-probe-mainland.zetx.tech.pages.dnsoe4.com` |
| HTTPS | EdgeOne 免费证书，已签发并部署 |

生产部署通过 TencentChina 的 Pages API 创建 Upload 项目并上传 ZIP。后续部署时，ZIP 内应直接包含 `package.json`、`edgeone.json`、`scripts/`、`public/`、`edge-functions/` 和构建生成的 `dist/`，不要在 ZIP 外再套一层 `probes/edgeone/` 目录。项目根目录保持为空，否则会出现 `Root dir not found`。

构建参数记录在 `edgeone.json` 中。没有外部依赖，`npm run build` 生成静态检查首页。Edge Function 位于 `edge-functions/api/probe.js`，映射到 `POST /api/probe`；健康检查位于 `edge-functions/api/health.js`，映射到 `GET /api/health`。

**区域选择很重要。**「全球可用区（不含中国大陆）」不会分配中国大陆节点，因此不能用于国内网络探测。中国大陆加速区的自定义域名需要完成 ICP 备案。Makers 默认预览域名带有临时访问授权，因此定时触发使用已绑定的稳定自定义域名。Edge Functions 通常在靠近请求发起方的节点执行；`edgeone-cn` 表示中国大陆视角，不保证广州节点。

## 环境变量

生产环境在 Makers 项目设置中配置以下变量。密钥只保存在 Makers 环境变量中，不提交到仓库。

| 变量名 | 生产配置 | 必填 |
| --- | --- | --- |
| `UPTIMER_API_BASE_URL` | `https://statusapi.zetx.tech` | 是 |
| `UPTIMER_PROBE_ID` | `edgeone-cn` | 是 |
| `UPTIMER_PROBE_TOKEN` | Uptimer 探针 Token | 是 |
| `UPTIMER_PROBE_TRIGGER_SECRET` | 随机触发密钥 | 是 |
| `UPTIMER_PROBE_CONCURRENCY` | `8` | 否 |
| `UPTIMER_PROBE_MAX_MONITORS_PER_RUN` | `32` | 否 |

`UPTIMER_API_BASE_URL` 必须指向 Worker API 域名 `statusapi.zetx.tech`，不要填前端站点 `status.zetx.tech`。`UPTIMER_PROBE_TOKEN` 用于访问探针配置与结果回传 API；`UPTIMER_PROBE_TRIGGER_SECRET` 仅用于授权外部定时器启动探测，两者不能互换。

## 国内定时触发

大陆触发任务运行在 `cu30`，每分钟执行一次：

- 脚本：`/var/data/bingo/uptimer-edgeone/trigger.sh`
- 密钥文件：`/var/data/bingo/uptimer-edgeone/trigger-secret`，权限 `0600`
- Cron：`* * * * *`
- 请求：`POST https://uptimer-cn-probe-mainland.zetx.tech/api/probe`

触发请求必须携带 `x-uptimer-trigger` 请求头。不要使用海外 GitHub Actions 作为触发源，否则 Edge Function 可能在海外节点执行。

## 启动探测

1. 确保 Uptimer Worker 和 D1 已包含 `0015_probe_regions.sql` 及后续探针迁移。
2. 探针 `edgeone-cn` 已在 Uptimer 中注册，类型 `edgeone`、Scope `domestic`、Region `cn`。
3. HTTP 监控默认使用 `probe_mode=multi_region`，EdgeOne 自动获得所有启用的 HTTP 监控配置并从中国大陆边缘节点探测。EdgeOne Edge Functions 不支持原始 TCP socket，因此只接收 HTTP 监控。
4. 确保 Makers 生产环境变量完整，域名 HTTPS 正常。
5. 大陆定时任务每分钟触发一次。成功响应包含 `probe_id`、`probed`、`config_revision`；有分配监控时还会包含 `ingest_status` 和接收数量。
6. 在 Uptimer 探针列表查看 `last_seen_at`、`last_result_at`、探针状态和区域延迟。

现有 HTTP 业务监控与 Uptimer API availability 均使用 `multi_region`。EdgeOne 负责中国大陆视角，七个独立 Durable Object 负责海外地区视角；各探针按监控自身的检查间隔独立运行。

部署后可检查：

- `GET https://uptimer-cn-probe-mainland.zetx.tech/api/health`：检查函数和环境变量配置。
- `GET https://uptimer-cn-probe-mainland.zetx.tech/api/health?check=api`：额外检查大陆节点到 `statusapi.zetx.tech` 的连通性。
- `POST https://uptimer-cn-probe-mainland.zetx.tech/api/probe`：执行配置拉取、目标探测和结果回传。

## 本地校验

在 `probes/edgeone` 下执行：

```sh
npm run build
npm test
```

运行时函数由 Makers 从 `edge-functions/api/` 自动扫描部署。

## 技术说明

- `GET /api/v1/probe/config` 返回监控配置及版本。
- EdgeOne 节点直接请求监控目标，生成 HTTP 延迟、状态码和关键字检测结果。
- `POST /api/v1/probe/ingest` 批量回传；`batch_id` 由每次调用生成，D1 提供去重。
- 仅支持 HTTP 监控（TCP/ICMP 需要另外部署可访问 Socket 的探针）。
- 定时器每分钟触发一次；监控数量超过单次上限时，每分钟轮换一个批次。每个监控的最短有效间隔为“批次数 × 60 秒”。
- 每次访问目标（包含重定向后的目标）前，使用阿里公共 DNS DoH JSON 接口校验 A/AAAA 记录；解析包含私网地址或校验失败时返回 `unknown`，不直接请求该目标。
- DNS 校验是出站请求前的安全检查，不等于将连接绑定到已验证的 IP；完整 DNS 重绑定防护需要支持 IP 绑定的独立连接层。
