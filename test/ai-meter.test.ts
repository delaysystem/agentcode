import { expect, test } from 'bun:test';
import {
  TurnAiMeter, runAiModel, globalAiUsage, clearGlobalAiUsage, maybeLogTurnAiUsage, AI_METER_LOG_SAMPLE,
} from '../cli/ai-meter.ts';
import { IntegrationPipeline, integrationSettings } from '../cli/integrations.ts';
import { NerSpanCache, NER_SPAN_CACHE_TTL_MS, sharedNerSpanCache, clearSharedNerSpanCache, splitNerLines } from '../cli/ner-span-cache.ts';
import { WorkersAiProvider } from '../cli/providers.ts';
import { Runtime, modelRetryDelayMs } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';
import type { Session } from '../cli/store.ts';

// --- choke point ---

test('runAiModel attempts only the first model of the ordered list', async () => {
  const seen: any[] = [];
  const raw = { response: '[]', usage: { prompt_tokens: 12, completion_tokens: 3 } };
  const out = await runAiModel({ run: async (m: string, p: any, o: any) => { seen.push([m, p, o]); return raw; } } as any,
    ['@cf/first/model', '@cf/second/model'], { hello: 1 }, { operation: 'ner', options: { gateway: { id: 'g' } } });
  expect(out).toBe(raw);
  expect(seen).toHaveLength(1);
  expect(seen[0][0]).toBe('@cf/first/model');
  expect(seen[0][1]).toEqual({ hello: 1 });
  expect(seen[0][2]).toEqual({ gateway: { id: 'g' } });
});

test('runAiModel calls ai.run with two args when no options are given', async () => {
  let argc = 0;
  await runAiModel({ run: async function (this: unknown, ...args: unknown[]) { argc = args.length; return {}; } } as any,
    ['@cf/m/model'], { a: 1 });
  expect(argc).toBe(2);
});

test('runAiModel rejects an empty model list without calling the binding', async () => {
  let calls = 0;
  const ai = { run: async () => { calls++; return {}; } } as any;
  await expect(runAiModel(ai, [], {})).rejects.toThrow('AI_MODEL_LIST_EMPTY');
  await expect(runAiModel(ai, [''], {})).rejects.toThrow('AI_MODEL_LIST_EMPTY');
  expect(calls).toBe(0);
});

test('runAiModel passes errors through unchanged and records the failure', async () => {
  const failure = new Error('PROVIDER_TIMEOUT');
  const meter = new TurnAiMeter();
  clearGlobalAiUsage();
  const seen = runAiModel({ run: async () => { throw failure; } } as any, ['@cf/m/model'], {}, { operation: 'infer', meter })
    .then(() => { throw new Error('UNEXPECTED_SUCCESS'); }, (e) => e);
  expect(await seen).toBe(failure);
  expect(meter.snapshot()).toMatchObject({ calls: 1, ok: 0, failed: 1, errors: { PROVIDER_TIMEOUT: 1 } });
  expect(globalAiUsage().failed).toBe(1);
});

test('runAiModel records backend-reported usage on the meter and globally', async () => {
  const meter = new TurnAiMeter();
  clearGlobalAiUsage();
  await runAiModel({ run: async () => ({ response: '{}', usage: { prompt_tokens: 12, completion_tokens: 4 } }) } as any,
    ['@cf/m/model'], {}, { operation: 'synthesize', meter });
  expect(meter.snapshot()).toMatchObject({
    calls: 1, ok: 1, failed: 0, inputTokens: 12, outputTokens: 4, attemptsWithUsage: 1,
  });
  expect(globalAiUsage()).toMatchObject({ calls: 1, inputTokens: 12, outputTokens: 4 });
});

test('runAiModel without a meter still feeds the global aggregate', async () => {
  clearGlobalAiUsage();
  await runAiModel({ run: async () => ({}) } as any, ['@cf/m/model'], {});
  expect(globalAiUsage().calls).toBe(1);
});

// --- meter aggregation ---

test('turn meter aggregates calls, tokens, models, and errors', () => {
  const meter = new TurnAiMeter();
  meter.record({ model: '@cf/a', operation: 'infer', ok: true, inputTokens: 10, outputTokens: 2 });
  meter.record({ model: '@cf/a', operation: 'ner', ok: true });
  meter.record({ model: 'trust-layer', operation: 'TRUST_DETECTION', ok: false, errorCode: 'TRUST_DETECTION_TIMEOUT' });
  expect(meter.snapshot()).toEqual({
    calls: 3, ok: 2, failed: 1, inputTokens: 10, outputTokens: 2, attemptsWithUsage: 1,
    byModel: {
      '@cf/a': { calls: 2, inputTokens: 10, outputTokens: 2 },
      'trust-layer': { calls: 1, inputTokens: 0, outputTokens: 0 },
    },
    errors: { TRUST_DETECTION_TIMEOUT: 1 },
  });
});

test('usage sampling logs below the rate and stays silent above it', () => {
  expect(AI_METER_LOG_SAMPLE).toBeGreaterThan(0);
  expect(AI_METER_LOG_SAMPLE).toBeLessThan(1);
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => { lines.push(args.join(' ')); };
  try {
    const meter = new TurnAiMeter();
    meter.record({ model: 'm', operation: 'infer', ok: true });
    maybeLogTurnAiUsage(7, meter.snapshot(), () => 0);
    maybeLogTurnAiUsage(8, meter.snapshot(), () => 0.999999);
    expect(lines).toHaveLength(1);
    const logged = JSON.parse(lines[0]);
    expect(logged.event).toBe('ai_usage');
    expect(logged.turnId).toBe(7);
    expect(logged.usage.calls).toBe(1);
  } finally {
    console.log = original;
  }
});

// --- quota fail-fast ---

test('disabled provider surfaces WORKERS_AI_DISABLED without mapping or transport', async () => {
  const provider = new WorkersAiProvider({ run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } } as any);
  await expect(provider.call('infer', {})).rejects.toThrow('WORKERS_AI_DISABLED');
});

test('quota exhaustion never retries at any attempt', () => {
  for (const attempt of [0, 1, 2, 3, 4]) expect(modelRetryDelayMs('WORKERS_AI_ERROR_4006', attempt)).toBeNull();
  // Neighboring codes keep their existing behavior.
  expect(modelRetryDelayMs('WORKERS_AI_ERROR_3006', 0, () => 0)).not.toBeNull();
  expect(modelRetryDelayMs('PROVIDER_RATE_LIMIT', 0, () => 0)).not.toBeNull();
  expect(modelRetryDelayMs('PRIMARY_TAIL_TIMEOUT', 0, () => 0)).not.toBeNull();
});

test('model call fails fast on quota exhaustion after a single attempt', async () => {
  let invocations = 0;
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async () => { invocations++; throw new Error('WORKERS_AI_ERROR_4006'); },
  };
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  runtime.reset();
  await expect(runtime.modelCall('infer', {}, 1, 0)).rejects.toThrow('WORKERS_AI_ERROR_4006');
  expect(invocations).toBe(1);
});

// --- provider/pipeline meter wiring ---

test('choke records model calls on the installed turn meter with the operation label', async () => {
  const meter = new TurnAiMeter();
  await runAiModel(
    { run: async () => ({ response: '{}', usage: { prompt_tokens: 9, completion_tokens: 3 } }) } as any,
    ['synthetic-model'], { text: 'hi' }, { operation: 'infer', meter },
  );
  const snapshot = meter.snapshot();
  expect(snapshot.calls).toBe(1);
  expect(snapshot.byModel['synthetic-model']).toEqual({ calls: 1, inputTokens: 9, outputTokens: 3 });
});

test('server NER records only the trust RPC on the turn meter (no model leg)', async () => {
  const meter = new TurnAiMeter();
  const s = { id: 'meter-test', tenant: 'meter-tenant', integrations: integrationSettings({}) } as Session;
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: { async detect() { return { spans: [], count: 0 }; }, async moderate() { return { safe: true, action: 'allow' }; } },
    AI: { async run(): Promise<never> { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  pipe.aiMeter = meter;
  pipe.begin(s, Date.now() + 60000);
  await pipe.protect(s, { msg: 'nothing sensitive here' }, 'input');
  const snapshot = meter.snapshot();
  expect(snapshot.calls).toBe(1);
  expect(snapshot.byModel['trust-layer'].calls).toBe(1);
});

// --- span cache TTL ---

test('span cache entries expire after the TTL and rescan', () => {
  let tick = 1_000_000;
  const cache = new NerSpanCache(undefined, 60_000, () => tick);
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  const first = 'AAA\nBBB';
  cache.observe({ text: first, lines: splitNerLines(first), scope, mode, restoreLine }, []);
  expect(cache.plan('AAA\nBBB', { scope, mode, restoreLine }).span).toBeNull();
  tick += 60_001;
  const plan = cache.plan('AAA\nBBB', { scope, mode, restoreLine });
  expect(plan.span?.text).toBe('AAA\nBBB');
  expect(plan.cached).toEqual([]);
});

test('span cache default TTL is one hour', () => {
  expect(NER_SPAN_CACHE_TTL_MS).toBe(3600000);
});

test('span cache clear drops lines, pairs, and multi-line spans', () => {
  const cache = new NerSpanCache();
  const scope = ['t', 's'], mode = 'fast', restoreLine = (l: string) => l;
  cache.observe({ text: 'AAA\nBBB', lines: splitNerLines('AAA\nBBB'), scope, mode, restoreLine }, [
    { text: 'AAA\nBBB', type: 'SECRET', start: 0, end: 7 },
  ]);
  cache.clear();
  const plan = cache.plan('AAA\nBBB', { scope, mode, restoreLine });
  expect(plan.span?.text).toBe('AAA\nBBB');
  expect(plan.cached).toEqual([]);
});

// --- shared cross-turn cache ---

const session = (id: string, tenant = 'shared-tenant'): Session =>
  ({ id, tenant, integrations: integrationSettings({}) }) as Session;

test('pipelines sharing a cache skip detection the second pipeline already scanned', async () => {
  clearSharedNerSpanCache();
  try {
    const cache = sharedNerSpanCache();
    expect(sharedNerSpanCache()).toBe(cache);
    const studio = () => {
      const calls: any[] = [];
      return { calls, TRUST_LAYER: { async detect(chunk: string, options: any) { calls.push(chunk); const at = chunk.indexOf('Ada Lovelace'); return at === -1 ? { spans: [], count: 0 } : { spans: [{ text: 'Ada Lovelace', type: 'PERSON', start: at, end: at + 12 }], count: 1 }; }, async moderate() { return { safe: true, action: 'allow' }; } } };
    };
    const noAi = { run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } };
    const trust1 = studio();
    const pipe1 = new IntegrationPipeline({ ...trust1, AI: noAi } as any, cache);
    const s1 = session('shared-session');
    pipe1.begin(s1, Date.now() + 60000);
    await pipe1.protect(s1, { msg: 'Ada Lovelace is here.' }, 'input');
    expect(trust1.calls).toHaveLength(1);
    // A new pipeline (next turn) reuses the scanned lines: zero new calls.
    const trust2 = studio();
    const pipe2 = new IntegrationPipeline({ ...trust2, AI: noAi } as any, cache);
    const s2 = session('shared-session');
    pipe2.begin(s2, Date.now() + 60000);
    const out = await pipe2.protect(s2, { msg: 'Ada Lovelace is here.' }, 'input');
    expect(trust2.calls).toHaveLength(0);
    expect(out.msg).not.toContain('Ada Lovelace');
  } finally {
    clearSharedNerSpanCache();
  }
});

test('shared cache isolates sessions: a new session rescans', async () => {
  clearSharedNerSpanCache();
  try {
    const cache = sharedNerSpanCache();
    const studio = () => {
      const calls: any[] = [];
      return { calls, TRUST_LAYER: { async detect(chunk: string, options: any) { calls.push(chunk); return { spans: [], count: 0 }; }, async moderate() { return { safe: true, action: 'allow' }; } } };
    };
    const noAi = { run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } };
    const trust1 = studio();
    const pipe1 = new IntegrationPipeline({ ...trust1, AI: noAi } as any, cache);
    const s1 = session('session-one');
    pipe1.begin(s1, Date.now() + 60000);
    await pipe1.protect(s1, { msg: 'same text' }, 'input');
    expect(trust1.calls).toHaveLength(1);
    const trust2 = studio();
    const pipe2 = new IntegrationPipeline({ ...trust2, AI: noAi } as any, cache);
    const s2 = session('session-two');
    pipe2.begin(s2, Date.now() + 60000);
    await pipe2.protect(s2, { msg: 'same text' }, 'input');
    expect(trust2.calls).toHaveLength(1);
  } finally {
    clearSharedNerSpanCache();
  }
});

test('default pipelines keep per-instance caches', async () => {
  const studio = () => {
    const calls: any[] = [];
    return { calls, TRUST_LAYER: { async detect(chunk: string, options: any) { calls.push(chunk); return { spans: [], count: 0 }; }, async moderate() { return { safe: true, action: 'allow' }; } } };
  };
  const noAi = { run: async (): Promise<never> => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } };
  const trust1 = studio();
  const pipe1 = new IntegrationPipeline({ ...trust1, AI: noAi } as any);
  const s1 = session('default-session');
  pipe1.begin(s1, Date.now() + 60000);
  await pipe1.protect(s1, { msg: 'same text' }, 'input');
  const trust2 = studio();
  const pipe2 = new IntegrationPipeline({ ...trust2, AI: noAi } as any);
  const s2 = session('default-session');
  pipe2.begin(s2, Date.now() + 60000);
  await pipe2.protect(s2, { msg: 'same text' }, 'input');
  expect(trust1.calls).toHaveLength(1);
  expect(trust2.calls).toHaveLength(1);
});
