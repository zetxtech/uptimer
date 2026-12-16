-- Orphan index: not created by any migration and not referenced by any query
-- (check_results reads sort on checked_at, never on id alone).
-- Dropping it removes one index write from every check_results insert.
DROP INDEX IF EXISTS idx_check_results_monitor_id_desc;
