-- F15 retention: gateway_webhook_events was write-mostly with no readers and
-- no cleanup, growing forever. This index serves the per-minute retention
-- DELETE (see src/gateway-retention.ts) so idle ticks pay one indexed seek
-- instead of a full SCAN.
CREATE INDEX IF NOT EXISTS gateway_webhook_events_created_idx
  ON gateway_webhook_events (created, updated);
