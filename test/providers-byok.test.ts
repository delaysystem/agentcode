import { afterEach, expect, test } from 'bun:test';
import {
  GoogleProvider, GroqProvider, OpenAiCompatProvider, SchemaDrivenProvider, WorkersAiProvider,
  buildTeamProvider, liveProvider, platformPinFromEnv, teamAiFromEnv,
} from '../cli/providers.ts';
import { liveReasoningProvider } from '../cli/fallback-ladder.ts';

const gateway = { gateway() {} } as any;
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const TEAM_ENV = {
  TEAM_AI_PROVIDER: 'openrouter',
  TEAM_AI_KEY: 'sk-or-team',
  TEAM_AI_MODEL: 'openai/gpt-4o-mini',
};

test('teamAiFromEnv reads the override triple, null unless provider+key', () => {
  expect(teamAiFromEnv(TEAM_ENV)).toEqual({ provider: 'openrouter', apiKey: 'sk-or-team', model: 'openai/gpt-4o-mini', baseUrl: undefined });
  expect(teamAiFromEnv({ ...TEAM_ENV, TEAM_AI_BASE_URL: 'https://x.test/v1' }).baseUrl).toBe('https://x.test/v1');
  expect(teamAiFromEnv({})).toBeNull();
  expect(teamAiFromEnv({ TEAM_AI_PROVIDER: 'openrouter' })).toBeNull();
  expect(teamAiFromEnv({ TEAM_AI_PROVIDER: 'openrouter', TEAM_AI_KEY: '  ' })).toBeNull();
});

test('liveProvider prefers the team override over policy kind', () => {
  const p = liveProvider({ provider: { kind: 'workers-ai' } }, { AI: gateway, ...TEAM_ENV } as any);
  expect(p).toBeInstanceOf(OpenAiCompatProvider);
  expect(p.model).toBe('openai/gpt-4o-mini');
});

test('liveReasoningProvider returns the override bare, never laddered', () => {
  const p = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, {
    AI: { run: async () => ({}), gateway: () => ({}) }, FALLBACK_LADDER: '1', ...TEAM_ENV,
  } as any) as { setLadderContext?: unknown };
  expect(p).toBeInstanceOf(OpenAiCompatProvider);
  expect(p.setLadderContext).toBeUndefined();
});

test('team google/groq reuse the existing classes with the team key', () => {
  const g = buildTeamProvider({ provider: 'google', apiKey: 'k', model: 'gemini-2.5-flash' }, { AI: gateway });
  expect(g).toBeInstanceOf(GoogleProvider);
  expect(g.model).toBe('gemini-2.5-flash');
  const q = buildTeamProvider({ provider: 'groq', apiKey: 'k', model: 'llama-x' }, { AI: gateway });
  expect(q).toBeInstanceOf(GroqProvider);
  expect(q.model).toBe('llama-x');
});

test('unknown providers and missing models fail loud, never platform', () => {
  expect(() => buildTeamProvider({ provider: 'skynet', apiKey: 'k', model: 'm' }, { AI: gateway }))
    .toThrow('BYOK_PROVIDER_UNSUPPORTED');
  expect(() => buildTeamProvider({ provider: 'openrouter', apiKey: 'k' } as never, { AI: gateway }))
    .toThrow('BYOK_MODEL_REQUIRED');
  expect(() => new OpenAiCompatProvider('k', 'bad model!', null, 'openrouter', gateway)).toThrow('BYOK_MODEL_INVALID');
  expect(new OpenAiCompatProvider('k', 'meta/model:free', null, 'openrouter', gateway).model).toBe('meta/model:free');
});

test('gateway-mapped providers run chat/completions through the binding', async () => {
  const seen: Array<{ provider: string; endpoint: string; headers: Record<string, string> }> = [];
  const ai = {
    gateway: (_id: string) => ({
      run: async (req: { provider: string; endpoint: string; headers: Record<string, string> }) => {
        seen.push({ provider: req.provider, endpoint: req.endpoint, headers: req.headers });
        return new Response(JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content: '{"kind":"reply","reply":"hi","action":null,"arguments":{}}' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }), { status: 200 });
      },
    }),
  } as any;
  const p = new OpenAiCompatProvider('sk-or-team', 'openai/gpt-4o-mini', null, 'openrouter', ai);
  const out = await p.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1);
  expect(out).toMatchObject({ reply: 'hi' });
  expect(seen).toHaveLength(1);
  expect(seen[0].provider).toBe('openrouter');
  expect(seen[0].endpoint).toBe('chat/completions');
  expect(seen[0].headers.Authorization).toBe('Bearer sk-or-team');
});

test('xai and custom go direct to their base URLs', async () => {
  const seen: string[] = [];
  globalThis.fetch = (async (url: unknown) => {
    seen.push(String(url));
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: '{"kind":"reply","reply":"hi","action":null,"arguments":{}}' } }],
    }), { status: 200 });
  }) as typeof fetch;
  const xai = buildTeamProvider({ provider: 'xai', apiKey: 'k', model: 'grok-3' }, {});
  await xai.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1);
  const custom = buildTeamProvider({ provider: 'custom', apiKey: 'k', model: 'm', baseUrl: 'https://llm.corp/v1/' }, {});
  await custom.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1);
  expect(seen).toEqual([
    'https://api.x.ai/v1/chat/completions',
    'https://llm.corp/v1/chat/completions',
  ]);
});

test('provider errors keep the BYOK taxonomy with key/model causes', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'invalid api key' } }), { status: 401 })) as typeof fetch;
  const p = buildTeamProvider({ provider: 'xai', apiKey: 'bad', model: 'grok-3' }, {});
  await expect(p.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1)).rejects.toThrow('BYOK_HTTP_401_KEY_REJECTED');
});

const CUSTOM_SCHEMA = {
  transport: { baseUrl: 'https://llm.test', path: '/v1/chat', timeoutMs: 60000 },
  auth: { type: 'header', name: 'X-Key' },
  request: { bodyTemplate: { model: '{{model}}', input: '{{messages}}', stream: false }, headers: { 'X-App': 't' } },
  response: { replyPath: 'output.text', errorPath: 'error.message' },
  model: 'acme-large',
};

test('custom schemas template, fetch direct, and extract by path', async () => {
  const seen: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  globalThis.fetch = (async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
    seen.push({ url: String(url), headers: (init?.headers ?? {}) as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ output: { text: '{"kind":"reply","reply":"hi","action":null,"arguments":{}}' } }), { status: 200 });
  }) as typeof fetch;
  const p = buildTeamProvider(
    { provider: 'custom', apiKey: 'team-key', model: 'acme-large', schema: CUSTOM_SCHEMA as never },
    {},
  );
  expect(p).toBeInstanceOf(SchemaDrivenProvider);
  const out = await p.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1);
  expect(out).toMatchObject({ reply: 'hi' });
  expect(seen).toHaveLength(1);
  expect(seen[0].url).toBe('https://llm.test/v1/chat');
  expect(seen[0].headers['X-Key']).toBe('team-key');
  expect(seen[0].headers['X-App']).toBe('t');
  const sent = seen[0].body as Record<string, unknown>;
  expect(sent.model).toBe('acme-large');
  expect(Array.isArray(sent.input)).toBe(true);
  expect(sent.stream).toBe(false);
});

test('custom schemas fail loud on missing schema, bad extraction, and errors', async () => {
  expect(() => buildTeamProvider({ provider: 'custom', apiKey: 'k', schema: undefined }, {}))
    .toThrow('BYOK_MODEL_REQUIRED');
  globalThis.fetch = (async () => new Response(JSON.stringify({ output: {} }), { status: 200 })) as typeof fetch;
  const empty = buildTeamProvider(
    { provider: 'custom', apiKey: 'k', model: 'm', schema: CUSTOM_SCHEMA as never }, {},
  );
  await expect(empty.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1)).rejects.toThrow('BYOK_EXTRACTION_EMPTY');
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: { message: 'quota gone' } }), { status: 429 })) as typeof fetch;
  const err = buildTeamProvider(
    { provider: 'custom', apiKey: 'k', model: 'm', schema: CUSTOM_SCHEMA as never }, {},
  );
  await expect(err.call('synthesize', { tools: [], utterance: 'hi' }, 1, 1)).rejects.toThrow(/^BYOK_HTTP_429/);
});

test('platform pin overrides the ladder primary; unknown ids are ignored', () => {
  expect(platformPinFromEnv({ TEAM_PLATFORM_MODEL: 'gemini-3.5-flash-lite' }))
    .toEqual({ kind: 'google', model: 'gemini-3.5-flash-lite' });
  expect(platformPinFromEnv({ TEAM_PLATFORM_MODEL: 'nope' })).toBeNull();
  expect(platformPinFromEnv({})).toBeNull();
  const pinned = liveProvider({ provider: { kind: 'workers-ai' } }, {
    AI: gateway, GOOGLE_API_KEY: 'k', TEAM_PLATFORM_MODEL: 'gemini-3.5-flash-lite',
  } as any);
  expect(pinned).toBeInstanceOf(GoogleProvider);
  expect(pinned.model).toBe('gemini-3.5-flash-lite');
  const plain = liveProvider({ provider: { kind: 'workers-ai' } }, { AI: { run: async () => ({}), gateway: () => ({}) } } as any);
  expect(plain).toBeInstanceOf(WorkersAiProvider);
});
