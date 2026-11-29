ALTER TABLE daily_check_rollups
  ADD COLUMN unknown_count INTEGER NOT NULL DEFAULT 0 CHECK (unknown_count >= 0);

-- Keep the last confirmed state for incident streaks while exposing the most
-- recent attempt as unknown when a probe cannot produce evidence.
CREATE TABLE service_status_next (
  service_id TEXT PRIMARY KEY REFERENCES services(id) ON DELETE CASCADE,
  current_status TEXT NOT NULL CHECK (current_status IN ('up', 'down', 'unknown')),
  last_known_status TEXT CHECK (last_known_status IN ('up', 'down')),
  latest_reason TEXT,
  checked_at TEXT NOT NULL,
  failing_since TEXT,
  failure_count INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  recovery_count INTEGER NOT NULL DEFAULT 0 CHECK (recovery_count >= 0)
);

INSERT INTO service_status_next (
  service_id, current_status, last_known_status, latest_reason, checked_at,
  failing_since, failure_count, recovery_count
)
SELECT service_id, current_status, current_status, latest_reason, checked_at,
       failing_since, failure_count, recovery_count
FROM service_status;

DROP TABLE service_status;
ALTER TABLE service_status_next RENAME TO service_status;

-- Service-level observations start with this migration. Older location-weighted
-- rollups cannot be reconstructed under the current failurePolicy without
-- inventing service outcomes, so the new history is intentionally not backfilled.
CREATE TABLE daily_service_rollups (
  service_id TEXT NOT NULL REFERENCES services(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  up_count INTEGER NOT NULL DEFAULT 0 CHECK (up_count >= 0),
  down_count INTEGER NOT NULL DEFAULT 0 CHECK (down_count >= 0),
  unknown_count INTEGER NOT NULL DEFAULT 0 CHECK (unknown_count >= 0),
  PRIMARY KEY (service_id, day)
);

CREATE INDEX daily_service_rollups_day_idx ON daily_service_rollups(day);
