-- Add indexes matching public incidents and health scheduler-run queries.
CREATE INDEX IF NOT EXISTS incidents_opened_at_idx ON incidents(opened_at DESC);
CREATE INDEX IF NOT EXISTS scheduler_runs_status_finished_idx ON scheduler_runs(status, finished_at DESC);
