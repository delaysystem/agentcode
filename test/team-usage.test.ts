import { afterEach, describe, expect, test } from 'bun:test';
import type { GatewayEnv } from '../src/gateway-env.ts';
import {
  checkConversationUsage, resetTeamAiCacheForTests, resolveTeamAi,
} from '../src/team-usage.ts';

const KEY = 'test-billing-internal-key-0123456789abcdef';
const TEAM = 'team-test';

const makeEnv = (over: Record<string, unknown> = {}) => ({
  PANEL_BASE_URL: 'https://panel.test',
  BILLING_INTERNAL_KEY: KEY,
  ...over,
} as unknown as GatewayEnv);

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  resetTeamAiCacheForTests();
});

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (url: unknown, init?: RequestInit) =>
    handler(String(url), init)) as typeof fetch;
}

const jsonOk = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });

describe('checkConversationUsage', () => {
  test('passes the Panel verdict through with the team action', async () => {
    stubFetch(async (url) => {
      expect(url).toBe('https://panel.test/internal/usage/check');
      return jsonOk({ allowed: false, reason: 'over_cap', duplicate: false, overcapAction: 'human' });
    });
    const check = await checkConversationUsage(makeEnv(), TEAM, 'conv-1');
    expect(check).toEqual({ allowed: false, reason: 'over_cap', duplicate: false, overcapAction: 'human', failOpen: false });
  });

  test('normalizes unknown actions to reply', async () => {
    stubFetch(async () => jsonOk({ allowed: false, reason: 'over_cap', overcapAction: 'nuke' }));
    const check = await checkConversationUsage(makeEnv(), TEAM, 'conv-1');
    expect(check.overcapAction).toBe('reply');
  });

  test('fails open on transport errors, bad status, and missing key', async () => {
    stubFetch(async () => { throw new Error('boom'); });
    expect((await checkConversationUsage(makeEnv(), TEAM, 'c')).allowed).toBe(true);
    stubFetch(async () => new Response('x', { status: 500 }));
    const degraded = await checkConversationUsage(makeEnv(), TEAM, 'c');
    expect(degraded.allowed).toBe(true);
    expect(degraded.failOpen).toBe(true);
    const nokey = await checkConversationUsage(makeEnv({ BILLING_INTERNAL_KEY: undefined }), TEAM, 'c');
    expect(nokey.allowed).toBe(true);
    expect(nokey.failOpen).toBe(true);
  });

  test('sends the team, conversation, and key header', async () => {
    let seen: { url: string; key: string | null; body: unknown } | null = null;
    stubFetch(async (url, init) => {
      seen = {
        url,
        key: new Headers(init?.headers).get('x-billing-key'),
        body: JSON.parse(String(init?.body)),
      };
      return jsonOk({ allowed: true });
    });
    await checkConversationUsage(makeEnv(), TEAM, 'conv-9');
    expect(seen).toEqual({
      url: 'https://panel.test/internal/usage/check',
      key: KEY,
      body: { teamId: TEAM, conversationId: 'conv-9' },
    });
  });
});

describe('resolveTeamAi', () => {
  const keyBody = { configured: true, state: 'free', provider: 'openrouter', model: 'm1', baseUrl: null, apiKey: 'sk-or-x' };

  test('returns byok credentials and caches per team', async () => {
    let calls = 0;
    stubFetch(async (url) => {
      calls++;
      expect(url).toBe(`https://panel.test/internal/team-key?team=${TEAM}`);
      return jsonOk(keyBody);
    });
    const env = makeEnv();
    const first = await resolveTeamAi(env, TEAM);
    expect(first).toEqual({
      mode: 'byok',
      credentials: { provider: 'openrouter', model: 'm1', baseUrl: null, apiKey: 'sk-or-x', state: 'free' },
      schema: null,
    });
    expect(await resolveTeamAi(env, TEAM)).toEqual(first);
    expect(calls).toBe(1);
  });

  test('passes custom schemas through; paid platform preference stays platform', async () => {
    const schema = { name: 's', model: 'm', transport: {}, auth: {}, request: {}, response: {} };
    stubFetch(async () => jsonOk({ ...keyBody, state: 'paid', preference: { kind: 'custom' }, schema }));
    const custom = await resolveTeamAi(makeEnv(), TEAM);
    expect(custom.mode).toBe('byok');
    expect((custom as { schema?: unknown }).schema).toEqual(schema);
    resetTeamAiCacheForTests();
    stubFetch(async () => jsonOk({
      ...keyBody, state: 'paid', provider: 'openai',
      preference: { kind: 'platform', model: 'gemini-3.5-flash-lite' },
    }));
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({
      mode: 'platform', platformModel: 'gemini-3.5-flash-lite',
    });
  });

  test('keyless platform pin survives the 404 path', async () => {
    stubFetch(async () => new Response(
      JSON.stringify({ configured: false, state: 'trialing', preference: { kind: 'platform', model: 'gemini-3.5-flash-lite' } }),
      { status: 404 },
    ));
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({
      mode: 'platform', platformModel: 'gemini-3.5-flash-lite',
    });
  });

  test('free team without a key is denied; others run platform', async () => {
    stubFetch(async () => new Response(JSON.stringify({ configured: false, state: 'free' }), { status: 404 }));
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({ mode: 'byok-required' });
    resetTeamAiCacheForTests();
    stubFetch(async () => new Response(JSON.stringify({ configured: false, state: 'paid' }), { status: 404 }));
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({ mode: 'platform', platformModel: null });
  });

  test('trial teams with a key still run platform', async () => {
    stubFetch(async () => jsonOk({ ...keyBody, state: 'trialing' }));
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({ mode: 'platform', platformModel: null });
  });

  test('transport errors fail open to platform; missing key is platform', async () => {
    stubFetch(async () => { throw new Error('boom'); });
    expect(await resolveTeamAi(makeEnv(), TEAM)).toEqual({ mode: 'platform' });
    expect(await resolveTeamAi(makeEnv({ BILLING_INTERNAL_KEY: undefined }), TEAM)).toEqual({ mode: 'platform' });
  });
});
