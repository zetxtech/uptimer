-- Default probe coverage becomes two locations: one overseas and one domestic.
--
-- The overseas vantage point is now an in-Worker cron probe: it runs in the same every-minute
-- cron as the rest of the scheduler and probes directly, so it costs no Durable Object
-- duration. The regional Durable Object probes stay registered for anyone who wants
-- per-region coverage, but they are disabled by default and can be re-enabled on the
-- probes page.

INSERT INTO probes (
  id, name, kind, scope, region, token_sha256, is_enabled, is_required,
  config_version, created_at, updated_at, offline_after_sec, health_started_at
)
VALUES (
  'worker-overseas', 'Overseas (Worker cron)', 'worker', 'overseas', 'overseas',
  lower(hex(randomblob(32))), 1, 1, 1,
  CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
  CAST(strftime('%s','now') AS INTEGER)
)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  kind = excluded.kind,
  scope = excluded.scope,
  region = excluded.region,
  is_enabled = 1,
  is_required = 1,
  updated_at = excluded.updated_at;

UPDATE probes
SET is_enabled = 0,
    updated_at = CAST(strftime('%s','now') AS INTEGER)
WHERE id IN (
  'cf-do-apac-ne',
  'cf-do-apac-se',
  'cf-do-weur',
  'cf-do-eeur',
  'cf-do-enam',
  'cf-do-wnam',
  'cf-do-oc'
);
