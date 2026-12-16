-- Per-monitor probe selection. The regional Durable Object probes stay enabled as an available
-- capability; a monitor chooses which probes check it via `probe_ids_json`. Monitors that do
-- not select a probe are no longer probed by it, so the two-region default stays cheap while
-- anyone can opt a monitor into per-region coverage when they create or edit it.
--
-- Existing monitors keep the two-region default (one overseas Worker probe + Mainland China).
-- The regional probes are re-enabled: they are selectable, just not selected.
-- NULL keeps the legacy "all enabled probes" semantics for rows created outside the admin API.

ALTER TABLE monitors ADD COLUMN probe_ids_json TEXT;

UPDATE monitors
SET probe_ids_json = '["worker-overseas","edgeone-cn"]',
    updated_at = CAST(strftime('%s','now') AS INTEGER)
WHERE probe_mode = 'multi_region';

UPDATE probes
SET is_enabled = 1,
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
