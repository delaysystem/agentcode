import { expect, test } from 'bun:test';
import { hash } from '../cli/common.ts';
import { Runtime, modelRetryDelayMs } from '../cli/runtime.ts';

const zero = () => 0;
const almostOne = () => 0.999999;

test('transient failures retry four times with exponential backoff', () => {
  const codes = [
    'GOOGLE_HTTP_400',
    'GOOGLE_HTTP_408', 'GOOGLE_HTTP_429', 'GOOGLE_HTTP_500', 'GOOGLE_HTTP_502', 'GOOGLE_HTTP_503', 'GOOGLE_HTTP_504',
    'GOOGLE_TIMEOUT', 'GOOGLE_GATEWAY_NETWORK_ERROR', 'GOOGLE_RESPONSE_MISSING', 'GOOGLE_GENERATION_INCOMPLETE_MAX_TOKENS',
    'REASONING_SCHEMA_INVALID', 'REASONING_JSON_INVALID',
    'WORKERS_AI_HTTP_400', 'WORKERS_AI_HTTP_408', 'WORKERS_AI_HTTP_429', 'WORKERS_AI_HTTP_503',
    'WORKERS_AI_CALL_FAILED_ERROR', 'WORKERS_AI_ERROR_3006',
    'PROVIDER_TIMEOUT', 'PROVIDER_RATE_LIMIT', 'UNKNOWN_PROVIDER_FAILURE',
  ];
  for (const code of codes) {
    expect(modelRetryDelayMs(code, 0, zero)).not.toBeNull();
    expect(modelRetryDelayMs(code, 1, zero)).not.toBeNull();
    expect(modelRetryDelayMs(code, 2, zero)).not.toBeNull();
    expect(modelRetryDelayMs(code, 3, zero)).not.toBeNull();
    expect(modelRetryDelayMs(code, 4, zero)).toBeNull();
  }
});

test('classified permanent failures keep two short retries', () => {
  const codes = [
    'GOOGLE_HTTP_400_SCHEMA_REJECTED', 'GOOGLE_HTTP_400_KEY_REVOKED', 'GOOGLE_HTTP_400_KEY_RESTRICTED',
    'GOOGLE_HTTP_400_SYSTEM_INSTRUCTION_REJECTED', 'GOOGLE_HTTP_401', 'GOOGLE_HTTP_403', 'GOOGLE_HTTP_404',
    'GOOGLE_HTTP_503_LOCATION_RESTRICTED',
    'WORKERS_AI_HTTP_401', 'WORKERS_AI_HTTP_404',
    'WORKERS_AI_AUTHENTICATION_FAILED', 'WORKERS_AI_MODEL_REJECTED', 'WORKERS_AI_JSON_SCHEMA_REJECTED',
    'SOME_UNKNOWN_FUTURE_CODE',
  ];
  for (const code of codes) {
    expect(modelRetryDelayMs(code, 0)).toBe(250);
    expect(modelRetryDelayMs(code, 1)).toBe(1000);
    expect(modelRetryDelayMs(code, 2)).toBeNull();
  }
});

test('budget exhaustion never retries', () => {
  for (const code of ['MODEL_BUDGET_EXHAUSTED', 'TURN_TIME_BUDGET_EXHAUSTED']) {
    for (const attempt of [0, 1, 2, 3, 4]) expect(modelRetryDelayMs(code, attempt)).toBeNull();
  }
  expect(modelRetryDelayMs('GOOGLE_HTTP_400', -1)).toBeNull();
});

test('transient backoff doubles each attempt within jitter bounds', () => {
  const floors = [250, 500, 1000, 2000];
  const ceilings = [500, 1000, 2000, 4000];
  for (let attempt = 0; attempt < 4; attempt++) {
    expect(modelRetryDelayMs('GOOGLE_HTTP_400', attempt, zero)).toBe(floors[attempt]);
    expect(modelRetryDelayMs('GOOGLE_HTTP_400', attempt, almostOne)).toBe(ceilings[attempt]);
  }
});

test('rate limits wait longer than other transient failures', () => {
  const floors = [1000, 2000, 4000, 4000];
  const ceilings = [2000, 4000, 8000, 8000];
  for (const code of ['PROVIDER_RATE_LIMIT', 'GOOGLE_HTTP_429', 'WORKERS_AI_HTTP_429']) {
    for (let attempt = 0; attempt < 4; attempt++) {
      expect(modelRetryDelayMs(code, attempt, zero)).toBe(floors[attempt]);
      expect(modelRetryDelayMs(code, attempt, almostOne)).toBe(ceilings[attempt]);
    }
    expect(modelRetryDelayMs(code, 4, zero)).toBeNull();
  }
});

test('default jitter stays inside the attempt bounds', () => {
  for (let i = 0; i < 25; i++) {
    const delay = modelRetryDelayMs('GOOGLE_HTTP_503', 1)!;
    expect(delay).toBeGreaterThanOrEqual(500);
    expect(delay).toBeLessThanOrEqual(1000);
  }
});

const inferValue = { topicCandidates: [{ topicId: 't', selfScore: 0.9 }], slotOps: [], flags: { needsClarification: false, language: 'en' } };
function flakyProvider(failures: number, code: string) {
  let calls = 0;
  return {
    provider: 'scripted-retry-probe', model: 'test-model', lastUsage: null, lastExchange: null, calls: () => calls,
    call: async () => { calls++; if (calls <= failures) throw new Error(code); return structuredClone(inferValue); },
  };
}
function runtimeFor(provider: any, budgets?: any) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', ...(budgets ? { budgets } : {}) } };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any);
  (runtime as any).reset();
  return runtime as any;
}

test('model call absorbs three transient 400s and succeeds on the fourth attempt', async () => {
  const provider = flakyProvider(3, 'GOOGLE_HTTP_400');
  const value = await runtimeFor(provider).modelCall('infer', {}, 1, 0);
  expect(value).toEqual(inferValue);
  expect(provider.calls()).toBe(4);
});

test('a bounded retry sequence completes inside a tight turn budget', async () => {
  const provider = flakyProvider(4, 'GOOGLE_HTTP_503');
  const runtime = runtimeFor(provider, { maxLlmCalls: 2 });
  const value = await runtime.modelCall('infer', {}, 1, 0);
  expect(value).toEqual(inferValue);
  expect(provider.calls()).toBe(5);
}, 20000);

test('model call still fails after three permanent 404s', async () => {
  const provider = flakyProvider(9, 'GOOGLE_HTTP_404');
  await expect(runtimeFor(provider).modelCall('infer', {}, 1, 0)).rejects.toThrow('GOOGLE_HTTP_404');
  expect(provider.calls()).toBe(3);
});
