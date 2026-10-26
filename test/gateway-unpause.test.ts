import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unpauseSessionAfterHookFailure } from '../src/escalate.ts';
import { Store, __resetStoreCachesForTests, type Session } from '../cli/store.ts';

const SECRET = 'c'.repeat(64);

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with every
// real migration applied in order.
function makeD1() {
  const sqlite = new Database(':memory:');
  for (const file of readdirSync(join(import.meta.dir, '../migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(import.meta.dir, '../migrations', file), 'utf8'));
  }
  const db = {
    prepare(sql: string) {
      const stmt = sqlite.prepare(sql);
      const bound = (params: unknown[]) => ({
        all: async <T,>() => ({ results: (stmt.all(...params) as T[]) ?? [] }),
        first: async <T,>() => ((stmt.get(...params) as T | undefined) ?? null),
        run: async () => {
          const info = stmt.run(...params);
          return { success: true, meta: { changes: Number(info.changes) } };
        },
      });
      return { bind: (...params: unknown[]) => bound(params), ...bound([]) };
    },
    batch: async (list: Array<{ run: () => Promise<unknown> }>) => {
      const out = [];
      for (const stmt of list) out.push(await stmt.run());
      return out;
    },
  } as unknown as D1Database;
  return { db, sqlite };
}

function makeSession(tenant: string, id: string): Session {
  const now = Date.now();
  return {
    schemaVersion: 1, id, tenant, subject: 'subj-' + id, channel: 'ch', bundleHash: 'bh',
    version: 0, created: now, updated: now, contentExpires: now + 3600_000,
    variables: {}, provenance: {}, activeSubagent: 'a', activeTopic: 't',
    turn: 0, pending: null, confirmed: false, degraded: false, pendingIntents: [],
    history: [], trace: [], genesis: {}, transferTimes: [], working: null,
  } as unknown as Session;
}

describe('unpauseSessionAfterHookFailure', () => {
  test('clears a paused handoff so retries re-run fresh', async () => {
    __resetStoreCachesForTests();
    const { db } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const s = makeSession('team-unpause', 'ws1');
    await store.create(s);
    const owner = await store.acquire('team-unpause', 'ws1');
    try {
      const loaded = await store.load('team-unpause', 'ws1');
      loaded.handoff = { channel: 'agent', pausedAt: Date.now() };
      await store.save(loaded, owner);
    } finally {
      await store.release('team-unpause', 'ws1', owner);
    }
    await unpauseSessionAfterHookFailure(store, 'team-unpause', 'ws1');
    expect((await store.load('team-unpause', 'ws1')).handoff).toBeUndefined();
  });

  test('no-op on unpaused sessions; never throws on missing rows', async () => {
    __resetStoreCachesForTests();
    const { db } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const s = makeSession('team-unpause', 'ws2');
    await store.create(s);
    await expect(unpauseSessionAfterHookFailure(store, 'team-unpause', 'ws2')).resolves.toBeUndefined();
    await expect(unpauseSessionAfterHookFailure(store, 'team-unpause', 'ws-missing')).resolves.toBeUndefined();
    expect((await store.load('team-unpause', 'ws2')).handoff).toBeUndefined();
  });
});
