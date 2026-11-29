ALTER TABLE notification_outbox
  ADD COLUMN suppressed INTEGER NOT NULL DEFAULT 0 CHECK (suppressed IN (0, 1));

ALTER TABLE notification_outbox
  ADD COLUMN blocked_until_open INTEGER NOT NULL DEFAULT 0 CHECK (blocked_until_open IN (0, 1));
