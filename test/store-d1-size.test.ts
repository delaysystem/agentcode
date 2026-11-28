import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonical } from '../cli/common.ts';
import { Store, __resetStoreCachesForTests, type Session } from '../cli/store.ts';

const SECRET = 'c'.repeat(64);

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

describe('Store D1 size cuts', () => {
  beforeEach(() => { __resetStoreCachesForTests(); });

  test('gzip shrinks large turns and messages stores only a dedup stub', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const tenant = 'team-size';
    const s = makeSession(tenant, 's-big');
    await store.create(s);
    const owner = await store.acquire(tenant, 's-big');
    try {
      const bigBlob = 'x'.repeat(20_000);
      const turn = {
        turnId: 0, kind: 'user-turn', status: 'COMPLETED', failure: undefined,
        clientInput: 'hi', messageId: 'm-big-1', messageHash: 'hash-1',
        results: Array.from({ length: 10 }, (_, i) => ({ blob: bigBlob, i })),
      };
      s.trace.push(turn);
      await store.save(s, owner, { message: { id: 'm-big-1', result: turn } });

      const tenantTok = store.token(tenant);
      const turnPayload = (sqlite.query('SELECT payload AS p FROM session_turns WHERE tenant=? AND session=? AND turn=0').get(tenantTok, 's-big') as { p: string }).p;
      const msgPayload = (sqlite.query('SELECT payload AS p FROM messages WHERE tenant=? AND session=?').get(tenantTok, 's-big') as { p: string }).p;
      const plainLen = new TextEncoder().encode(canonical(turn)).length;

      // Gzipped ciphertext must be materially smaller than the plain JSON
      // that the pre-fix encrypt() stored (base64 inflates; still < 70%).
      expect(turnPayload.length).toBeLessThan(plainLen * 0.7);
      // The dedup copy is a pointer stub, not a second full turn.
      expect(msgPayload.length).toBeLessThan(5000);

      // The stub still resolves to the canonical turn for dedup replay.
      expect(await store.message(tenant, 's-big', 'm-big-1')).toEqual(turn);
      const loaded = await store.load(tenant, 's-big');
      expect(loaded.trace).toHaveLength(1);
      expect(loaded.trace[0]).toEqual(turn);
    } finally {
      await store.release(tenant, 's-big', owner);
    }
  });

  test('tampered ciphertext fails closed', async () => {
    const { db, sqlite } = makeD1();
    const store = new Store(db, SECRET, 'latest');
    const tenant = 'team-tamper';
    const s = makeSession(tenant, 's-tamper');
    await store.create(s);
    const owner = await store.acquire(tenant, 's-tamper');
    try {
      s.trace.push({ turnId: 0, kind: 'user-turn' });
      await store.save(s, owner);
      const tenantTok = store.token(tenant);
      const row = sqlite.query('SELECT payload AS p FROM session_turns WHERE tenant=? AND session=? AND turn=0').get(tenantTok, 's-tamper') as { p: string };
      const parts = row.p.split('.');
      parts[parts.length - 1] = Buffer.from('tampered').toString('base64');
      await expect(store.open(tenant, 's-tamper:turn:0', parts.join('.'))).rejects.toThrow('STATE_INTEGRITY_FAILED');
    } finally {
      await store.release(tenant, 's-tamper', owner);
    }
  });
});
