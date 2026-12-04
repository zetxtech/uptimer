-- Register independent Durable Object probes for every supported overseas region.
-- Internal-only probes receive opaque random credential values; no bearer tokens are issued.
INSERT INTO probes (
  id, name, kind, scope, region, token_sha256, is_enabled, is_required,
  config_version, created_at, updated_at, offline_after_sec, health_started_at
)
VALUES
  (
    'cf-do-apac-ne', 'Asia-Pacific Northeast', 'durable_object', 'overseas', 'apac-ne',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-apac-se', 'Asia-Pacific Southeast', 'durable_object', 'overseas', 'apac-se',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-weur', 'Western Europe', 'durable_object', 'overseas', 'weur',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-eeur', 'Eastern Europe', 'durable_object', 'overseas', 'eeur',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-enam', 'North America East', 'durable_object', 'overseas', 'enam',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-wnam', 'North America West', 'durable_object', 'overseas', 'wnam',
    lower(hex(randomblob(32))), 1, 1, 1,
    CAST(strftime('%s','now') AS INTEGER), CAST(strftime('%s','now') AS INTEGER), 900,
    CAST(strftime('%s','now') AS INTEGER)
  ),
  (
    'cf-do-oc', 'Oceania', 'durable_object', 'overseas', 'oc',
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
SET name = 'Retired Cloudflare global probe',
    region = 'legacy-global',
    is_enabled = 0,
    is_required = 0,
    updated_at = CAST(strftime('%s','now') AS INTEGER)
WHERE id = 'cf-do';

UPDATE monitors
SET probe_mode = 'multi_region',
    updated_at = CAST(strftime('%s','now') AS INTEGER)
WHERE type = 'http' AND probe_mode != 'multi_region';
