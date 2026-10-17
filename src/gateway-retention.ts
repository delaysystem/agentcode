/// <reference types="@cloudflare/workers-types" />
// F15 retention: TTL purge for gateway_webhook_events, previously write-mostly
// with no readers and no cleanup. Runs piggybacked on the existing per-minute
// gateway cron tick (see scheduled() in index.ts): one small batch per tick
// drains quietly with no new state table and no daily write spike. Idle ticks
// pay a single indexed seek that matches zero rows.
//
// A row is purgeable only when BOTH created and updated are older than
// WEBHOOK_EVENT_RETENTION_MS (7 days). Rationale:
//   - Nothing SELECTs this table (verified: only INSERT ... ON CONFLICT DO
//     NOTHING for dedupe plus status UPDATEs by PK), so purging cannot break
//     a read path; it only shrinks the redelivery-dedupe window to 7 days.
//   - Queue redelivery spans minutes (max_retries 3, 30s retry delay, then
//     DLQ), so a row quiet for 7 days can never be reprocessed; QUEUED or
//     PROCESSING rows that old are debris from a settled queue.
//   - The double-timestamp predicate keeps rows with recent activity on
//     either stamp, whatever the status.

export const WEBHOOK_EVENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
// Victim rows per cron tick. 1440 ticks/day x 500 = 720k rows/day drain,
// far above webhook volume; each batch is one indexed statement.
export const WEBHOOK_EVENT_RETENTION_BATCH_LIMIT = 500;

export type WebhookPurgeCounts = { events: number };

export async function purgeOldWebhookEvents(
  db: D1Database,
  now = Date.now(),
): Promise<WebhookPurgeCounts> {
  const cutoff = now - WEBHOOK_EVENT_RETENTION_MS;
  const deleted = await db
    .prepare(`DELETE FROM gateway_webhook_events WHERE rowid IN (
      SELECT rowid FROM gateway_webhook_events
      WHERE created < ? AND updated < ? LIMIT ?)`)
    .bind(cutoff, cutoff, WEBHOOK_EVENT_RETENTION_BATCH_LIMIT)
    .run();
  return { events: deleted.meta.changes ?? 0 };
}
