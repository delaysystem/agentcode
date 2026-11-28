-- D1 size fix: gateway_idempotency was append-only with no purge. This
-- index serves the per-minute retention DELETE (see src/gateway-retention.ts)
-- so idle ticks pay one indexed seek instead of a full SCAN.
CREATE INDEX IF NOT EXISTS gateway_idempotency_created_idx
  ON gateway_idempotency (created);
