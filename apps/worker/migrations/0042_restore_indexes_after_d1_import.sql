CREATE INDEX IF NOT EXISTS idx_check_results_monitor_time
  ON check_results(monitor_id, checked_at);

CREATE INDEX IF NOT EXISTS idx_check_results_probe_time
  ON check_results(probe_id, checked_at);

CREATE INDEX IF NOT EXISTS idx_outages_monitor_start
  ON outages(monitor_id, started_at);

CREATE INDEX IF NOT EXISTS idx_incident_updates_incident_time
  ON incident_updates(incident_id, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS uq_notification_event_channel
  ON notification_deliveries(event_key, channel_id);

CREATE INDEX IF NOT EXISTS idx_incident_monitors_monitor
  ON incident_monitors(monitor_id);

CREATE INDEX IF NOT EXISTS idx_incident_monitors_incident
  ON incident_monitors(incident_id);

CREATE INDEX IF NOT EXISTS idx_maintenance_window_monitors_monitor
  ON maintenance_window_monitors(monitor_id);

CREATE INDEX IF NOT EXISTS idx_maintenance_window_monitors_window
  ON maintenance_window_monitors(maintenance_window_id);

CREATE INDEX IF NOT EXISTS idx_monitor_daily_rollups_day
  ON monitor_daily_rollups(day_start_at);

CREATE INDEX IF NOT EXISTS idx_monitor_daily_rollups_monitor_day
  ON monitor_daily_rollups(monitor_id, day_start_at);

DROP INDEX IF EXISTS idx_monitors_group_sort;
CREATE INDEX idx_monitors_group_sort
  ON monitors(group_name, group_sort_order, sort_order, id);

CREATE INDEX IF NOT EXISTS idx_public_snapshot_fragments_snapshot_generated
  ON public_snapshot_fragments(snapshot_key, generated_at);

CREATE UNIQUE INDEX IF NOT EXISTS uq_probes_token_sha256
  ON probes(token_sha256);

CREATE INDEX IF NOT EXISTS idx_probe_batches_received
  ON probe_batches(received_at);

CREATE INDEX IF NOT EXISTS idx_monitor_probe_state_probe
  ON monitor_probe_state(probe_id, last_checked_at);

CREATE INDEX IF NOT EXISTS idx_probe_check_results_monitor_time
  ON probe_check_results(monitor_id, checked_at);

CREATE INDEX IF NOT EXISTS idx_probe_check_results_probe_time
  ON probe_check_results(probe_id, checked_at);

CREATE INDEX IF NOT EXISTS idx_probe_health_events_pending
  ON probe_health_events(completed_at, last_attempt_at, occurred_at);

CREATE INDEX IF NOT EXISTS idx_notification_group_monitors_monitor
  ON notification_group_monitors(monitor_id);

CREATE INDEX IF NOT EXISTS idx_notification_group_channels_channel
  ON notification_group_channels(channel_id);

CREATE INDEX IF NOT EXISTS idx_notification_group_pending_group
  ON notification_group_pending_events(group_id, id);

CREATE INDEX IF NOT EXISTS idx_notification_group_batches_created
  ON notification_group_batches(created_at, id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_monitors_heartbeat_token
  ON monitors(heartbeat_token);

CREATE INDEX IF NOT EXISTS idx_outage_updates_outage_time
  ON outage_updates(outage_id, created_at);

CREATE INDEX IF NOT EXISTS idx_outage_metadata_outage
  ON outage_metadata(outage_id, id);

CREATE INDEX IF NOT EXISTS idx_notification_deliveries_retry
  ON notification_deliveries(status, next_attempt_at);

CREATE INDEX IF NOT EXISTS idx_incidents_similar_group_id
  ON incidents(similar_group_id);

CREATE UNIQUE INDEX IF NOT EXISTS uq_incidents_outage_id
  ON incidents(outage_id)
  WHERE outage_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_monitors_heartbeat_deadline
  ON monitors(heartbeat_deadline_at)
  WHERE type = 'heartbeat' AND heartbeat_deadline_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_heartbeat_escalations_due
  ON heartbeat_escalations(status, due_at);