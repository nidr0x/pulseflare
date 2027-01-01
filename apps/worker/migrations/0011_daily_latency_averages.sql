ALTER TABLE daily_check_rollups ADD COLUMN latency_sum_ms INTEGER NOT NULL DEFAULT 0 CHECK (latency_sum_ms >= 0);
ALTER TABLE daily_check_rollups ADD COLUMN latency_count INTEGER NOT NULL DEFAULT 0 CHECK (latency_count >= 0);

UPDATE daily_check_rollups
SET latency_sum_ms = last_latency_ms, latency_count = 1
WHERE last_latency_ms IS NOT NULL AND latency_count = 0;
