import { expect, test } from 'bun:test';
import type { GatewayEnv } from '../src/gateway-env.ts';
import { attemptMarkTwice, bearerToken } from '../src/gateway-env.ts';
import { corpusById, corpusIds } from '../src/corpus.ts';
import {
  publishSessionEventBestEffort, realtimePublishFailures, resetRealtimePublishFailuresForTests,
} from '../src/realtime.ts';

test('bearerToken is header-only: query access_token is ignored (SEC-20)', () => {
  expect(bearerToken(new Request('https://gw.test/v1/me', { headers: { Authorization: 'Bearer tok-abc' } }))).toBe('tok-abc');
  expect(bearerToken(new Request('https://gw.test/v1/me', { headers: { Authorization: 'bearer   tok-xyz  ' } }))).toBe('tok-xyz');
  expect(bearerToken(new Request('https://gw.test/v1/me?access_token=tok-leak'))).toBeNull();
  expect(bearerToken(new Request('https://gw.test/v1/me'))).toBeNull();
  expect(bearerToken(new Request('https://gw.test/v1/me', { headers: { Authorization: 'Basic dG9r' } }))).toBeNull();
});

test('attemptMarkTwice runs once on success, twice on failure, then rethrows (FLK-27)', async () => {
  let calls = 0;
  await attemptMarkTwice(async () => { calls++; });
  expect(calls).toBe(1);
  calls = 0;
  await attemptMarkTwice(async () => { calls++; if (calls === 1) throw new Error('D1_BLIP'); });
  expect(calls).toBe(2);
  calls = 0;
  await expect(attemptMarkTwice(async () => { calls++; throw new Error('D1_DOWN'); })).rejects.toThrow('D1_DOWN');
  expect(calls).toBe(2);
});

test('best-effort publish resolves on room failure, logging + counting it (FLK-10)', async () => {
  resetRealtimePublishFailuresForTests();
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
  try {
    const seen: Array<{ url: string; method: string; publish: string | null; body: unknown }> = [];
    const envFor = (status: number, throws: boolean) => ({
      SESSION_ROOM: {
        getByName: (id: string) => ({
          fetch: async (url: string, init: RequestInit) => {
            if (id !== 'gw-session-1') throw new Error('wrong room: ' + id);
            if (throws) throw new Error('ROOM_UNREACHABLE');
            seen.push({
              url, method: (init.method ?? 'GET').toUpperCase(),
              publish: new Headers(init.headers).get('X-Gateway-Publish'),
              body: JSON.parse(String(init.body)),
            });
            return new Response('{}', { status });
          },
        }),
      },
    }) as unknown as GatewayEnv;
    await publishSessionEventBestEffort(envFor(200, false), 'gw-session-1', { type: 'turn' });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('https://session-room/publish');
    expect(seen[0].method).toBe('POST');
    expect(seen[0].publish).toBe('1');
    expect(seen[0].body).toEqual({ type: 'turn' });
    expect(realtimePublishFailures.count).toBe(0);
    // 500 and transport throw both resolve (never fail the turn) but count + log.
    await publishSessionEventBestEffort(envFor(500, false), 'gw-session-1', { type: 'turn' });
    await publishSessionEventBestEffort(envFor(200, true), 'gw-session-1', { type: 'turn' });
    expect(realtimePublishFailures.count).toBe(2);
    expect(errors.filter((l) => l.includes('realtime_publish_failed'))).toHaveLength(2);
  } finally {
    console.error = realError;
  }
});

test('corpus loads once per isolate and shares the id index (COST-22)', async () => {
  const logs: string[] = [];
  const realLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(' ')); };
  try {
    const ids = await corpusIds();
    expect(ids.length).toBeGreaterThan(0);
    expect(await corpusIds()).toEqual(ids);
    const first = await corpusById(ids[0]);
    expect(first?.id).toBe(ids[0]);
    expect(await corpusById('agents-example-9/nope.agent')).toBeUndefined();
    // One cold-load measurement for the whole file, however many callers.
    expect(logs.filter((l) => l.includes('corpus_cold_load'))).toHaveLength(1);
  } finally {
    console.log = realLog;
  }
});
