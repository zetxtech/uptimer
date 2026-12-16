# Multi-region probes

Uptimer can collect observations from independent network viewpoints while keeping
**Cloudflare D1 as the single source of truth**.

```text
Mainland scheduler (1 min)
  -> EdgeOne Edge Function (mainland edge node)
     -> GET  /api/v1/probe/config
     -> probe targets directly
     -> POST /api/v1/probe/ingest

Cloudflare Cron (1 min)
  -> Worker scheduler (TCP / heartbeat / worker-mode monitors)
  -> overseas probe (default): direct in-Worker checks, no Durable Object
  -> 7 independent regional Durable Object probes (selected per monitor; unselected shards never wake)
     -> APAC Northeast / APAC Southeast
     -> Western Europe / Eastern Europe
     -> North America East / North America West
     -> Oceania

All regions -> D1 (check_results / monitor_probe_state / monitor_state)
            -> public snapshots -> status page
            -> webhooks / Resend
```

## Data model

| Table                 | Purpose                                                                        |
| --------------------- | ------------------------------------------------------------------------------ |
| `probes`              | Probe registry: kind, scope, region, token hash, required flag, config version |
| `probe_batches`       | Batch idempotency (`probe_id`, `batch_id`)                                     |
| `monitor_probe_state` | Per-probe state machine and streaks                                            |
| `probe_check_results` | Raw per-region observations                                                    |
| `check_results`       | **Aggregated timeline**: one row per monitor per evaluation                    |
| `monitors.probe_mode` | `worker` (existing cron) or `multi_region` (probe ingest)                      |

HTTP monitors use `multi_region` by default and are checked by the probes they select. EdgeOne probes mainland China; the overseas default is the in-Worker cron probe (probe id `worker-overseas`), which checks targets directly without a Durable Object and consumes no DO duration. Each monitor keeps a JSON list of probe ids (`probe_ids`); new and existing monitors default to Overseas + Mainland China. The seven regional Durable Object probes stay enabled and are selected per monitor when creating or editing it (selected shards wake on demand and hibernate when idle). TCP monitors remain on the Worker path unless explicitly switched. A missing or unreadable list falls back to every enabled probe, so a monitor can never go silently unchecked.

## Aggregation

- Operator states (`paused`, `maintenance`) are never overridden.
- Enabled, compatible required probes drive the global state; optional probe success cannot mask required failures.
- At least three failed required probes confirm `down` when three or more are configured. With one or two required probes, all must fail.
- Probes that have never reported still count as required locations, preventing a partial rollout from creating false positives.
- Without a failure quorum, a fresh successful required probe reports `up`.
- Stale required probes keep the established state instead of flapping when there is no failure quorum or successful required probe.
- Freshness is `max(3 × interval_sec, 300s)`, capped at one hour.
- Outages and notifications follow global transitions only.

## Probe API

Probe tokens (`Authorization: Bearer upt_probe_...`) are separate from the admin token.

- `GET /api/v1/probe/config` — monitor assignment plus `config_revision`.
- `POST /api/v1/probe/ingest` — up to 64 results per batch, idempotent by `batch_id`.

## Admin

- UI: `/admin/probes` (linked from the admin header) - create probes, toggle enabled/required,
  rotate tokens, bump config version, delete, and switch a monitor between `worker` and
  `multi_region`; a monitor's probe locations are set with `probe_ids` (for example
  `["worker-overseas", "edgeone-cn", "cf-do-weur"]`).
- API: `GET/POST /api/v1/admin/probes`, `PATCH /api/v1/admin/probes/:id`,
  `POST /api/v1/admin/probes/:id/rotate-token`, `POST /api/v1/admin/probes/:id/bump-config`,
  `DELETE /api/v1/admin/probes/:id`.

Probe health is evaluated every minute using the latest heartbeat and `offline_after_sec`
(default 900, range 60–86400 seconds). New or re-enabled probes have a grace period; disabled
probes do not alert. Config requests, result reports, and idle overseas shards update the heartbeat.

The analytics page shows regional average latency and check success rate, plus counts of successful,
failed, and unknown checks. Success rate is `up / (up + down)` and excludes unknown results. Missing
buckets remain gaps. Raw probe history follows `retention_check_results_days`.

Transitions emit `probe.offline` and `probe.online` through configured Webhook and Telegram channels.
Add these events to `enabled_events` when a channel uses an explicit event whitelist. Failed deliveries
are retried after at least 120 seconds for up to 24 hours; delivery may be repeated after network or
process failures, so consumers should deduplicate by `event_id`.

## Outbound DNS safety checks

Before network connections, the Cloudflare Worker checks public A and AAAA answers via
`https://cloudflare-dns.com/dns-query`. The mainland EdgeOne HTTP probe uses the JSON API at
`https://dns.alidns.com/resolve`. A hostname is rejected if any returned address is private,
loopback, link-local, or otherwise reserved, or if DNS verification fails. Redirect destinations
are checked again; a DNS rejection returns `unknown` rather than a confirmed outage.

The checks increase DNS requests and are a preflight defense, not DNS pinning: the subsequent
`fetch()` and TCP connection still use the platform's own resolver. Cloudflare Workers
`resolveOverride` cannot pin arbitrary third-party hosts outside the Worker's zone. A separate
outbound transport capable of connecting to validated IPs is required for complete rebinding
protection.

## Overseas Durable Object regions

The Worker dispatches seven independent Durable Object probes when `UPTIMER_DO_PROBES = "1"`; each region only runs for monitors that selected it:

| Probe ID        | Region             | Location hint |
| --------------- | ------------------ | ------------- |
| `cf-do-apac-ne` | APAC Northeast     | `apac-ne`     |
| `cf-do-apac-se` | APAC Southeast     | `apac-se`     |
| `cf-do-weur`    | Western Europe     | `weur`        |
| `cf-do-eeur`    | Eastern Europe     | `eeur`        |
| `cf-do-enam`    | North America East | `enam`        |
| `cf-do-wnam`    | North America West | `wnam`        |
| `cf-do-oc`      | Oceania            | `oc`          |

- Every region has a separate probe ID, per-probe state, history, heartbeat, and stable Durable Object name.
- `UPTIMER_DO_SHARD_COUNT` (1-8, default 3) controls the shard count within each region; three shards keep regional invocations below the Workers subrequest budget as the monitor set grows.
- Deterministic sharding uses `monitor id % shard_count`, so each region checks every assigned monitor exactly once per interval.
- Shards are woken on demand: the dispatcher wakes a region's shard only when that region has checks due for it; skipped shards hibernate instead of consuming Durable Object duration. Set `UPTIMER_DO_DISPATCH_DUE_ONLY = "0"` to restore waking every shard on every tick. Paused monitors are never probed: both the shard dispatch and the probe assignment endpoint filter them out.
- Each check runs a single attempt per region and interval. Failures are absorbed by the monitor state machine's confirmation thresholds, so slow or failing targets cannot multiply Durable Object wall-clock time and trigger-style targets are not invoked repeatedly.
- Only `probe_mode = 'multi_region'` monitors are assigned to these probes.
- The first creation uses the region's `locationHint`; Cloudflare placement hints are best-effort and do not pin an exact city.
- The legacy `cf-do` global probe is retired by the migration. Existing history is retained.
- Cloudflare does not currently spawn Durable Objects in South America, Africa, or the Middle East. Those hints fall back to nearby supported locations, so they are not represented as local probes here.

See `probes/edgeone/README.md` for the mainland probe deployment.
