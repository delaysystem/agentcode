import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store, __resetStoreCleanupThrottleForTests } from '../cli/store.ts';

const SECRET = 'a'.repeat(64);
const TENANT = 'team-cleanup';

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with every
// real migration applied in order: cleanup SQL runs verbatim.
function makeD1() {
  const sqlite = new Database(':memory:');
  for (const file of readdirSync(join(import.meta.dir, '../migrations')).filter((f) => f.endsWith('.sql')).sort()) {
    sqlite.exec(readFileSync(join(import.meta.dir, '../migrations', file), 'utf8'));
  }
  let statements = 0;
  const db = {
    prepare(sql: string) {
      statements++;
      const stmt = sqlite.prepare(sql);
      const bound = (params: unknown[]) => ({
        all: async <T,>() => ({ results: (stmt.all(...params) as T[]) ?? [] }),
        first: async <T,>() => ((stmt.get(...params) as T | undefined) ?? null),
        run: async () => {
          const info = stmt.run(...params);
          return { success: true, meta: { changes: Number(info.changes) } };
        },
      });
      // D1 statements run bound or bare (batch takes both); mirror that.
      return { bind: (...params: unknown[]) => bound(params), ...bound([]) };
    },
    batch: async (list: Array<{ run: () => Promise<unknown> }>) => {
      statements++;
      const out = [];
      for (const stmt of list) out.push(await stmt.run());
      return out;
    },
  } as unknown as D1Database;
  return { db, sqlite, issued: () => statements };
}

function seedSessions(sqlite: Database, store: Store) {
  const tenant = store.token(TENANT);
  const now = Date.now();
  const insertSession = sqlite.prepare(
    'INSERT INTO sessions(tenant,id,version,schema_version,payload,created,updated,content_expires) VALUES(?,?,?,?,?,?,?,?)');
  const insertTurn = sqlite.prepare('INSERT INTO session_turns(tenant,session,turn,payload,completed) VALUES(?,?,?,?,?)');
  const insertMessage = sqlite.prepare('INSERT INTO messages(tenant,session,key,payload) VALUES(?,?,?,?)');
  insertSession.run(tenant, 's-expired', 1, 1, '{}', 1, 1, 1);
  insertTurn.run(tenant, 's-expired', 0, '{}', 1);
  insertMessage.run(tenant, 's-expired', 'm1', '{}');
  insertSession.run(tenant, 's-live', 1, 1, '{}', now, now, now + 3600_000);
  insertTurn.run(tenant, 's-live', 0, '{}', 1);
  insertMessage.run(tenant, 's-live', 'm1', '{}');
}

describe('Store.cleanup retention throttle', () => {
  beforeEach(() => { __resetStoreCleanupThrottleForTests(); });

  test('first cleanup claims and purges expired content, keeps live rows', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    seedSessions(sqlite, store);
    await store.cleanup();
    const tenant = store.token(TENANT);
    const sessions = sqlite.query('SELECT id FROM sessions WHERE tenant=?').all(tenant) as Array<{ id: string }>;
    expect(sessions.map((r) => r.id).sort()).toEqual(['s-live']);
    expect((sqlite.query('SELECT COUNT(*) AS n FROM session_turns WHERE tenant=? AND session=?').get(tenant, 's-expired') as { n: number }).n).toBe(0);
    expect((sqlite.query('SELECT COUNT(*) AS n FROM session_turns WHERE tenant=? AND session=?').get(tenant, 's-live') as { n: number }).n).toBe(1);
    expect((sqlite.query('SELECT COUNT(*) AS n FROM messages WHERE tenant=? AND session=?').get(tenant, 's-expired') as { n: number }).n).toBe(0);
    expect((sqlite.query('SELECT next AS next FROM maintenance WHERE key=?').get('retention') as { next: number }).next).toBeGreaterThan(Date.now());
  });

  test('repeat cleanups within the window issue zero D1 statements', async () => {
    const { db, sqlite, issued } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    seedSessions(sqlite, store);
    await store.cleanup();
    const before = issued();
    await store.cleanup();
    await new Store(db, SECRET, 'latest').cleanup();
    expect(issued() - before).toBe(0);
  });

  test('reset re-arms the attempt (unclaimed while the minute has not elapsed)', async () => {
    const { db, sqlite, issued } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    seedSessions(sqlite, store);
    await store.cleanup();
    const before = issued();
    __resetStoreCleanupThrottleForTests();
    await store.cleanup();
    // Exactly the maintenance claim attempt; the GC batch stays skipped
    // because the D1-side claim (next <= now) does not re-fire.
    expect(issued() - before).toBe(1);
  });
});
