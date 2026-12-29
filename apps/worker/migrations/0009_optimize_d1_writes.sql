-- Reduce D1 row writes for the free tier:
-- 1. Drop redundant and unused secondary indexes.
-- 2. Collapse scheduler_runs to a single 'latest' row.
DROP INDEX IF EXISTS notification_outbox_pending_idx;
DROP INDEX IF EXISTS check_results_service_recorded_idx;
DROP INDEX IF EXISTS check_results_recorded_idx;
DROP INDEX IF EXISTS scheduler_runs_started_idx;
DROP INDEX IF EXISTS scheduler_runs_status_finished_idx;

INSERT OR REPLACE INTO scheduler_runs (
  id, started_at, finished_at, status, services_checked, up_count, down_count, error_message
)
SELECT
  'latest',
  started_at,
  finished_at,
  status,
  services_checked,
  up_count,
  down_count,
  error_message
FROM scheduler_runs
ORDER BY COALESCE(finished_at, started_at) DESC
LIMIT 1;

DELETE FROM scheduler_runs WHERE id != 'latest';
