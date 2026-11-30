ALTER TABLE monitor_daily_rollups ADD COLUMN avg_failed_latency_ms INTEGER;

UPDATE monitor_daily_rollups AS rollup
SET avg_failed_latency_ms = failed.avg_failed_latency_ms
FROM (
  SELECT
    monitor_id,
    CAST(checked_at / 86400 AS INTEGER) * 86400 AS day_start_at,
    CAST(ROUND(AVG(latency_ms)) AS INTEGER) AS avg_failed_latency_ms
  FROM check_results
  WHERE status = 'down' AND latency_ms >= 0
  GROUP BY monitor_id, day_start_at
) AS failed
WHERE rollup.monitor_id = failed.monitor_id
  AND rollup.day_start_at = failed.day_start_at;
