import { Database } from "bun:sqlite";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  purgeOldWebhookEvents,
  IDEMPOTENCY_RETENTION_BATCH_LIMIT,
  IDEMPOTENCY_RETENTION_MS,
  WEBHOOK_EVENT_RETENTION_BATCH_LIMIT,
  WEBHOOK_EVENT_RETENTION_MS,
} from "../src/gateway-retention.ts";

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with the
// real migration DDL applied: the purge runs its shipped SQL verbatim.
function makeD1() {
  const sqlite = new Database(":memory:");
  for (const file of ["0009_gateway.sql", "0012_gateway_webhook_retention.sql", "0015_gateway_idempotency_retention.sql"]) {
    sqlite.exec(readFileSync(join(import.meta.dir, "../migrations", file), "utf8"));
  }
  const db = {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          const stmt = sqlite.prepare(sql);
          return {
            all: async <T,>() => ({ results: (stmt.all(...params) as T[]) ?? [] }),
            first: async <T,>() => ((stmt.get(...params) as T | undefined) ?? null),
            run: async () => {
              const info = stmt.run(...params);
              return { success: true, meta: { changes: Number(info.changes) } };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

const NOW = 1792200000000; // fixed epoch-ms; cutoff = NOW - 7d
const DAY_MS = 24 * 60 * 60 * 1000;

type Fixture = ReturnType<typeof makeD1>;
let fx: Fixture;
beforeEach(() => { fx = makeD1(); });

function seedEvent(eventId: string, status: string, created: number, updated: number): void {
  fx.sqlite.prepare(`INSERT INTO gateway_webhook_events
    (tenant, channel_id, event_id, status, result, created, updated)
    VALUES ('t1', 'ch1', ?, ?, NULL, ?, ?)`)
    .run(eventId, status, created, updated);
}

function eventIds(): string[] {
  return (fx.sqlite.prepare(`SELECT event_id FROM gateway_webhook_events ORDER BY event_id`)
    .all() as { event_id: string }[]).map(row => row.event_id);
}

describe("gateway webhook retention purge (F15)", () => {
  test("purges events quiet 7+ days on both stamps, whatever the status", async () => {
    const old = NOW - 8 * DAY_MS;
    for (const [id, status] of [["e1", "DELIVERED"], ["e2", "IGNORED"], ["e3", "FAILED"],
        ["e4", "QUEUED"], ["e5", "PROCESSING"]] as const) {
      seedEvent(id, status, old, old);
    }
    seedEvent("fresh", "DELIVERED", NOW - DAY_MS, NOW - DAY_MS);

    const purged = await purgeOldWebhookEvents(fx.db, NOW);
    expect(purged).toEqual({ events: 5, idempotency: 0 });
    expect(eventIds()).toEqual(["fresh"]);
  });

  test("keeps rows with recent activity on either stamp", async () => {
    const old = NOW - 8 * DAY_MS;
    seedEvent("updated-recent", "PROCESSING", old, NOW - DAY_MS);
    seedEvent("created-recent", "DELIVERED", NOW - DAY_MS, NOW - DAY_MS);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 0, idempotency: 0 });
    expect(eventIds()).toEqual(["created-recent", "updated-recent"]);
  });

  test("boundary: stamps exactly at the cutoff are kept, one ms older purges", async () => {
    const cutoff = NOW - WEBHOOK_EVENT_RETENTION_MS;
    seedEvent("edge", "DELIVERED", cutoff, cutoff);
    seedEvent("past", "DELIVERED", cutoff - 1, cutoff - 1);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 1, idempotency: 0 });
    expect(eventIds()).toEqual(["edge"]);
  });

  test("re-running the purge is a no-op (idempotent)", async () => {
    const old = NOW - 8 * DAY_MS;
    seedEvent("old", "DELIVERED", old, old);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 1, idempotency: 0 });
    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 0, idempotency: 0 });
    expect(eventIds()).toEqual([]);
  });

  test("caps victims per tick at the batch limit", async () => {
    expect(WEBHOOK_EVENT_RETENTION_BATCH_LIMIT).toBeLessThanOrEqual(1000);
    const old = NOW - 8 * DAY_MS;
    const insert = fx.sqlite.prepare(`INSERT INTO gateway_webhook_events
      (tenant, channel_id, event_id, status, result, created, updated)
      VALUES ('t1', 'ch1', ?, 'DELIVERED', NULL, ?, ?)`);
    const bulk = fx.sqlite.transaction((count: number) => {
      for (let i = 0; i < count; i++) insert.run(`bulk${i}`, old, old);
    });
    bulk(WEBHOOK_EVENT_RETENTION_BATCH_LIMIT + 3);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual(
      { events: WEBHOOK_EVENT_RETENTION_BATCH_LIMIT, idempotency: 0 });
    // Remainder drains on the next tick.
    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 3, idempotency: 0 });
  });

  function seedIdem(tenant: string, key: string, endpoint: string, created: number): void {
    fx.sqlite.prepare(`INSERT INTO gateway_idempotency
      (tenant, idem_key, endpoint, payload_hash, status, response, created)
      VALUES (?, ?, ?, 'h', 200, '{}', ?)`)
      .run(tenant, key, endpoint, created);
  }

  function idemKeys(): string[] {
    return (fx.sqlite.prepare(`SELECT idem_key FROM gateway_idempotency ORDER BY idem_key`)
      .all() as { idem_key: string }[]).map(row => row.idem_key);
  }

  test("purges idempotency keys older than 7 days, keeps fresh keys", async () => {
    const old = NOW - 8 * DAY_MS;
    seedIdem("t1", "k-old1", "ep", old);
    seedIdem("t1", "k-old2", "ep", old);
    seedIdem("t1", "k-fresh", "ep", NOW - DAY_MS);

    const purged = await purgeOldWebhookEvents(fx.db, NOW);
    expect(purged).toEqual({ events: 0, idempotency: 2 });
    expect(idemKeys()).toEqual(["k-fresh"]);
  });

  test("idempotency boundary: exactly at cutoff kept, one ms older purges", async () => {
    const cutoff = NOW - IDEMPOTENCY_RETENTION_MS;
    seedIdem("t1", "edge", "ep", cutoff);
    seedIdem("t1", "past", "ep", cutoff - 1);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 0, idempotency: 1 });
    expect(idemKeys()).toEqual(["edge"]);
  });

  test("caps idempotency victims per tick at the batch limit", async () => {
    expect(IDEMPOTENCY_RETENTION_BATCH_LIMIT).toBeLessThanOrEqual(1000);
    const old = NOW - 8 * DAY_MS;
    const insert = fx.sqlite.prepare(`INSERT INTO gateway_idempotency
      (tenant, idem_key, endpoint, payload_hash, status, response, created)
      VALUES ('t1', ?, 'ep', 'h', 200, '{}', ?)`);
    const bulk = fx.sqlite.transaction((count: number) => {
      for (let i = 0; i < count; i++) insert.run(`bulk${i}`, old);
    });
    bulk(IDEMPOTENCY_RETENTION_BATCH_LIMIT + 3);

    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual(
      { events: 0, idempotency: IDEMPOTENCY_RETENTION_BATCH_LIMIT });
    expect(await purgeOldWebhookEvents(fx.db, NOW)).toEqual({ events: 0, idempotency: 3 });
  });
});
