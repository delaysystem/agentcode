import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Store, __resetStoreCachesForTests, type Session } from '../cli/store.ts';

const SECRET = 'b'.repeat(64);

// Real SQLite (bun:sqlite) behind a minimal D1-compatible shim, with every
// real migration applied in order: the throttled SQL runs verbatim.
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

describe('Store D1 write/read cuts', () => {
  beforeEach(() => { __resetStoreCachesForTests(); });

  test('rapid saves skip the lease-expiry rewrite but still persist state', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const tenant = 'team-lease';
    const s = makeSession(tenant, 's1');
    await store.create(s);
    const owner = await store.acquire(tenant, 's1');
    const tenantTok = store.token(tenant);
    const expiresAtAcquire = (sqlite.query('SELECT expires AS e FROM leases WHERE tenant=? AND session=?').get(tenantTok, 's1') as { e: number }).e;
    s.trace.push({ turnId: 0 });
    await store.save(s, owner);
    await store.save(s, owner);
    await store.save(s, owner);
    // No refresh: expiry is still the acquire-time value (a rewrite would
    // stamp a later now()+240s). Versions still bumped; the turn row landed.
    expect((sqlite.query('SELECT expires AS e FROM leases WHERE tenant=? AND session=?').get(tenantTok, 's1') as { e: number }).e).toBe(expiresAtAcquire);
    await store.release(tenant, 's1', owner);
    expect(s.version).toBe(3);
    expect((sqlite.query('SELECT COUNT(*) AS n FROM session_turns WHERE tenant=? AND session=?').get(tenantTok, 's1') as { n: number }).n).toBe(1);
    expect(expiresAtAcquire).toBeGreaterThan(Date.now());
  });

  test('lease refresh still fires for unknown owners (safe default)', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const tenant = 'team-lease-unknown';
    const s = makeSession(tenant, 's2');
    await store.create(s);
    const owner = await store.acquire(tenant, 's2');
    __resetStoreCachesForTests(); // evict the acquire timestamp: owner unknown
    const tenantTok = store.token(tenant);
    // Backdate instead of sleeping (FLK-37): the grant is now()+240s (see
    // Store.acquire), so minus half stays a valid lease (save's expires>now
    // guard passes) while a skipped refresh would leave this exact value
    // behind. No clock race: after > backdated proves the UPDATE ran.
    const LEASE_BACKDATE_MS = 120_000;
    const backdated = Date.now() + LEASE_BACKDATE_MS;
    sqlite.query('UPDATE leases SET expires = ? WHERE tenant=? AND session=?').run(backdated, tenantTok, 's2');
    await store.save(s, owner);
    const after = (sqlite.query('SELECT expires AS e FROM leases WHERE tenant=? AND session=?').get(tenantTok, 's2') as { e: number }).e;
    expect(after).toBeGreaterThan(backdated);
    await store.release(tenant, 's2', owner);
  });

  test('pendingActions tracks intent writes without rescanning', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const tenant = 'team-intent';
    const s = makeSession(tenant, 's3');
    await store.create(s);
    const owner = await store.acquire(tenant, 's3');
    try {
      await store.save(s, owner, { intent: { key: 'k1', payload: { status: 'pending', action: 'actA' } } });
      expect(await store.pendingActions(tenant, 's3')).toEqual(['actA']);
      // Cached: deleting the row underneath does not change the answer.
      sqlite.exec('DELETE FROM intents');
      expect(await store.pendingActions(tenant, 's3')).toEqual(['actA']);
      // ...but a successful complete-save updates the cache (no phantom).
      await store.save(s, owner, { intent: { key: 'k1', payload: { status: 'complete', invocation: { action: 'actA' } } } });
      expect(await store.pendingActions(tenant, 's3')).toEqual([]);
    } finally {
      await store.release(tenant, 's3', owner);
    }
  });

  test('wrapped key cache serves new instances, erase invalidates', async () => {
    const { db } = makeD1();
    const tenant = 'team-keycache';
    const a = new Store(db, SECRET, 'latest');
    const s = makeSession(tenant, 's4');
    s.subject = a.token('raw-subj-s4'); // production form: subjects are tokens
    await a.create(s);
    const sealed = await a.seal(tenant, 's4', { hello: 'world' }, s.subject);
    // Fresh instance, no instance-level key: served via the module cache.
    const b = new Store(db, SECRET, 'latest');
    expect(await b.open(tenant, 's4', sealed)).toEqual({ hello: 'world' });
    // Erase drops the D1 row AND the cache: a fresh instance must fail.
    await a.eraseSubject(tenant, 'raw-subj-s4');
    const c = new Store(db, SECRET, 'latest');
    expect(c.open(tenant, 's4', sealed)).rejects.toThrow('SUBJECT_CONTENT_KEY_ERASED');
  });
});
