import { afterEach, expect, test } from 'bun:test';
import { GEMINI_3_5_FLASH_LITE_MODEL, GoogleDirectProvider, GoogleProvider, liveProvider } from '../cli/providers.ts';

const gateway = { gateway() {} } as any;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

test('Google reasoning defaults to Gemini 3.5 Flash-Lite', () => {
  expect(GEMINI_3_5_FLASH_LITE_MODEL).toBe('gemini-3.5-flash-lite');
  expect(new GoogleProvider('synthetic-key', undefined, gateway).model).toBe('gemini-3.5-flash-lite');
  expect(liveProvider({ provider: { kind: 'google' } }, { GOOGLE_API_KEY: 'synthetic-key', AI: gateway }).model).toBe('gemini-3.5-flash-lite');
});

test('Google reasoning honors an explicit policy model', () => {
  expect(liveProvider({ provider: { kind: 'google', model: 'synthetic-custom-model' } }, { GOOGLE_API_KEY: 'synthetic-key', AI: gateway }).model).toBe('synthetic-custom-model');
});

test('google-direct kind needs no AI binding and shares the model default', () => {
  const direct = liveProvider({ provider: { kind: 'google-direct' } }, { GOOGLE_API_KEY: 'synthetic-key' });
  expect(direct).toBeInstanceOf(GoogleDirectProvider);
  expect(direct.provider).toBe('google-direct');
  expect(direct.model).toBe('gemini-3.5-flash-lite');
  expect(() => liveProvider({ provider: { kind: 'google-direct' } }, {})).toThrow('GOOGLE_API_KEY_REQUIRED');
});

test('google-direct posts the shared body straight to generativelanguage', async () => {
  let seen: { url: string; init: any } | null = null;
  globalThis.fetch = (async (url: any, init: any) => {
    seen = { url: String(url), init };
    return new Response(JSON.stringify({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: '{"kind":"reply","reply":"hi","action":null,"arguments":{}}' }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2 } }), { status: 200 });
  }) as any;
  const direct = new GoogleDirectProvider('synthetic-key');
  const out = await direct.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1);
  expect(out).toMatchObject({ reply: 'hi' });
  expect(seen!.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  expect(seen!.init.method).toBe('POST');
  expect(seen!.init.headers['x-goog-api-key']).toBe('synthetic-key');
  expect(JSON.parse(seen!.init.body).contents).toBeDefined();
  expect(direct.lastUsage).toEqual({ inputTokens: 3, outputTokens: 2 });
});

test('google-direct network failures keep the GOOGLE_ availability taxonomy', async () => {
  globalThis.fetch = (async () => { throw new Error('socket hang up'); }) as any;
  const direct = new GoogleDirectProvider('synthetic-key');
  await expect(direct.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1)).rejects.toThrow('GOOGLE_DIRECT_NETWORK_ERROR');
});
