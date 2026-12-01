import { afterEach, beforeEach, expect, test } from 'bun:test';
import { TurnAiMeter, clearGlobalAiUsage } from '../cli/ai-meter.ts';
import { hash } from '../cli/common.ts';
import {
  LADDER_DEFAULTS, L4_UNAVAILABLE_REPLY, LadderReasoningProvider, WorkersAiBreaker,
  clearLadderMetrics, isAccountExhaustion, isAvailabilityFailure, ladderConfigFromEnv,
  ladderMetricsSnapshot, liveReasoningProvider, maybeLogLadderTurn, recordLadderTurn,
  resetWorkersAiBreaker, workersAiBreaker,
} from '../cli/fallback-ladder.ts';
import { IntegrationPipeline, integrationSettings } from '../cli/integrations.ts';
import {
  CEREBRAS_QWEN_3_8_27B_MODEL, FREEMODEL_MODEL, GEMINI_3_5_FLASH_LITE_MODEL, GROQ_QWEN_27B_MODEL, REGOLO_MODEL, VIREONIX_MODEL, WORKERS_AI_GEMMA_4_MODEL, WORKERS_AI_MODEL,
  WorkersAiProvider,
} from '../cli/providers.ts';
import { Runtime } from '../cli/runtime.ts';
import type { Session } from '../cli/store.ts';

// The breaker and ladder metrics are isolate-global: every test leaves them
// clean so neither this file nor later files observe leaked state. Breaker
// decision logs are asserted in the breaker tests; elsewhere they stay silent.
const realLog = console.log;
beforeEach(() => { console.log = () => {}; });
afterEach(() => {
  console.log = realLog;
  resetWorkersAiBreaker();
  clearLadderMetrics();
  clearGlobalAiUsage();
});

function captureLogs() {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: any[]) => { lines.push(args.join(' ')); };
  return { lines, restore: () => { console.log = original; } };
}

function fakeProvider(opts: {
  provider?: string; model?: string; value?: unknown;
  usage?: { inputTokens: number; outputTokens: number } | null;
  fail?: (n: number) => unknown;
} = {}): any {
  const calls: any[] = [];
  const provider: any = {
    provider: opts.provider ?? 'cloudflare-workers-ai',
    model: opts.model ?? WORKERS_AI_MODEL,
    lastUsage: null, lastExchange: null, aiMeter: null, calls,
    call: async (operation: string, input: any) => {
      calls.push([operation, input]);
      const failure = opts.fail?.(calls.length);
      if (failure !== undefined && failure !== null && failure !== false) {
        throw failure instanceof Error ? failure : new Error(String(failure));
      }
      provider.lastUsage = opts.usage === undefined ? { inputTokens: 5, outputTokens: 2 } : opts.usage;
      return opts.value ?? { ok: true };
    },
  };
  return provider;
}

const WA = (model = WORKERS_AI_MODEL) => ({ provider: 'cloudflare-workers-ai', model });
const GROQ = { provider: 'cloudflare-ai-gateway/groq', model: GROQ_QWEN_27B_MODEL };
const GOOGLE = { provider: 'cloudflare-ai-gateway/google-ai-studio', model: GEMINI_3_5_FLASH_LITE_MODEL };

function ladderOf(primary: any, l1: any[] = [], l2: any[] = [], env: unknown = {}, clock?: { now: number }) {
  const config = ladderConfigFromEnv(env);
  const breaker = new WorkersAiBreaker(clock ? () => clock.now : Date.now, () => {});
  const ladder = new LadderReasoningProvider(primary, l1, l2, config, breaker);
  return { ladder, config, breaker };
}

// --- config ---

test('ladder defaults enable every layer with a sane order and attempts', () => {
  expect(ladderConfigFromEnv({})).toEqual({
    ...LADDER_DEFAULTS,
    order: ['L1', 'L2'],
    l2Providers: ['groq', 'google', 'regolo', 'routmy', 'anyapi', 'dreamprompting', 'experimentallabs', 'freemodel'],
  });
  expect(LADDER_DEFAULTS).toMatchObject({ enabled: true, l1: true, l2: true, l3: true, l1Attempts: 1, l2Attempts: 1 });
});

test('kill switches accept every TRUST_FAST_NER=0 spelling', () => {
  for (const off of ['0', 'off', 'false', 'no', 'OFF', ' False ', 'NO']) {
    const config = ladderConfigFromEnv({ FALLBACK_LADDER: off, FALLBACK_L1: off, FALLBACK_L2: off, FALLBACK_L3: off });
    expect(config).toMatchObject({ enabled: false, l1: false, l2: false, l3: false });
  }
  expect(ladderConfigFromEnv({ FALLBACK_L1: '1', FALLBACK_L2: 'yes' })).toMatchObject({ l1: true, l2: true });
});

test('rung order, models, and attempts come from env with clamping', () => {
  const config = ladderConfigFromEnv({
    FALLBACK_ORDER: 'L2,L1', FALLBACK_L2_PROVIDERS: 'google', FALLBACK_L1_MODELS: '@cf/a,@cf/b',
    FALLBACK_L1_ATTEMPTS: '9', FALLBACK_L2_ATTEMPTS: '0', FALLBACK_BREAKER_COOLDOWN_MS: '50',
    FALLBACK_LOG_SAMPLE: '2',
  });
  expect(config.order).toEqual(['L2', 'L1']);
  expect(config.l2Providers).toEqual(['google']);
  expect(config.l1Models).toEqual(['@cf/a', '@cf/b']);
  expect(config.l1Attempts).toBe(3);
  expect(config.l2Attempts).toBe(1);
  expect(config.breakerCooldownMs).toBe(1000);
  expect(config.logSample).toBe(1);
});

test('unknown order tokens fall back to the default without failing', () => {
  expect(ladderConfigFromEnv({ FALLBACK_ORDER: 'L9,,bogus' }).order).toEqual(['L1', 'L2']);
  expect(ladderConfigFromEnv({ FALLBACK_L2_PROVIDERS: 'mistral' }).l2Providers).toEqual(LADDER_DEFAULTS.l2Providers);
});

test('direct OpenAI-compatible kinds parse from env in order', () => {
  expect(ladderConfigFromEnv({ FALLBACK_L2_PROVIDERS: 'freemodel,regolo,bogus' }).l2Providers)
    .toEqual(['freemodel', 'regolo']);
  expect(ladderConfigFromEnv({ FALLBACK_L2_PROVIDERS: 'vireonix,regolo' }).l2Providers)
    .toEqual(['vireonix', 'regolo']);
});

// --- taxonomy ---

test('account exhaustion matches mapped and raw 4006 shapes only', () => {
  for (const error of [
    new Error('WORKERS_AI_ERROR_4006'),
    { code: 4006 }, { code: '4006' }, { status: 429, code: 4006 },
    { message: 'AiError: you have used up your daily free allocation of 10,000 neurons.' },
    new Error('request failed: Used Up Your Daily Free Allocation, retry tomorrow'),
  ]) expect(isAccountExhaustion(error)).toBe(true);
  for (const error of [
    new Error('PROVIDER_RATE_LIMIT'), new Error('WORKERS_AI_ERROR_3006'),
    { status: 429 }, { code: 3006 }, null, undefined, 'WORKERS_AI_ERROR_4006', 4006,
  ]) expect(isAccountExhaustion(error)).toBe(false);
});

test('availability class covers provider-side failures, never verdicts or budgets', () => {
  for (const code of [
    'PROVIDER_TIMEOUT', 'PRIMARY_TAIL_TIMEOUT', 'PROVIDER_RATE_LIMIT', 'WORKERS_AI_ERROR_4006', 'WORKERS_AI_HTTP_429',
    'WORKERS_AI_CALL_FAILED_TIMEOUT', 'WORKERS_AI_JSON_SCHEMA_REJECTED', 'WORKERS_AI_MODEL_REJECTED',
    'GOOGLE_HTTP_429', 'GOOGLE_HTTP_400', 'GOOGLE_TIMEOUT', 'GOOGLE_GATEWAY_NETWORK_ERROR',
    'GOOGLE_RESPONSE_MISSING', 'GOOGLE_GENERATION_INCOMPLETE_MAX_TOKENS',
    'GROQ_HTTP_500', 'GROQ_TIMEOUT', 'GROQ_HTTP_429',
    'CEREBRAS_HTTP_412', 'CEREBRAS_HTTP_500', 'CEREBRAS_TIMEOUT', 'CEREBRAS_GATEWAY_NETWORK_ERROR',
  ]) expect(isAvailabilityFailure(code)).toBe(true);
  for (const code of [
    'REASONING_SCHEMA_INVALID', 'REASONING_JSON_INVALID', 'TRUST_DETECTION_TIMEOUT',
    'TOXICITY_INPUT_BLOCKED', 'PII_MAPPING_BUDGET_EXHAUSTED', 'MODEL_BUDGET_EXHAUSTED',
    'TURN_TIME_BUDGET_EXHAUSTED', 'SESSION_EXPIRED', 'GOOGLE_API_KEY_REQUIRED',
    'GOOGLE_HTTP_403_KEY_RESTRICTED', 'GROQ_HTTP_401_KEY_REJECTED',
    'CEREBRAS_API_KEY_REQUIRED', 'CEREBRAS_HTTP_401_KEY_REJECTED', 'UNKNOWN_PROVIDER_FAILURE', '',
  ]) expect(isAvailabilityFailure(code)).toBe(false);
});

// --- breaker ---

function quietBreaker(clock: { now: number }) {
  const lines: string[] = [];
  return { lines, breaker: new WorkersAiBreaker(() => clock.now, (line) => lines.push(line)) };
}

test('breaker opens on exhaustion only, with an explicit log and counter', () => {
  const clock = { now: 1_000_000 };
  const { lines, breaker } = quietBreaker(clock);
  expect(breaker.gate(60_000)).toMatchObject({ allow: true, probe: false });
  expect(lines).toHaveLength(0);
  breaker.record('other');
  breaker.record('success');
  expect(breaker.snapshot().state).toBe('closed');
  expect(lines).toHaveLength(0);
  breaker.record('exhaustion', 'WORKERS_AI_ERROR_4006');
  const snapshot = breaker.snapshot();
  expect(snapshot).toMatchObject({ state: 'open', opens: 1, lastExhaustionCode: 'WORKERS_AI_ERROR_4006' });
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0])).toMatchObject({ event: 'fallback_breaker', decision: 'open' });
  expect(breaker.gate(60_000).allow).toBe(false);
  expect(breaker.snapshot().shortCircuits).toBe(1);
  expect(JSON.parse(lines[1])).toMatchObject({ event: 'fallback_breaker', decision: 'short-circuit' });
});

test('breaker half-open probe closes on success and re-opens on exhaustion', () => {
  const clock = { now: 1_000_000 };
  const { lines, breaker } = quietBreaker(clock);
  breaker.record('exhaustion');
  clock.now += 60_000;
  const probe = breaker.gate(60_000);
  expect(probe).toMatchObject({ allow: true, probe: true, state: 'half-open' });
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ decision: 'half-open-probe' });
  // A second concurrent gate short-circuits while the probe is in flight.
  expect(breaker.gate(60_000).allow).toBe(false);
  breaker.record('exhaustion');
  expect(breaker.snapshot()).toMatchObject({ state: 'open', opens: 2 });
  clock.now += 60_000;
  expect(breaker.gate(60_000).probe).toBe(true);
  breaker.record('success');
  expect(breaker.snapshot()).toMatchObject({ state: 'closed', halfOpenSuccesses: 1 });
  expect(JSON.parse(lines.at(-1)!)).toMatchObject({ decision: 'close' });
  expect(breaker.gate(60_000).allow).toBe(true);
});

test('breaker probe settles closed on non-exhaustion outcomes', () => {
  const clock = { now: 1_000_000 };
  const { breaker } = quietBreaker(clock);
  breaker.record('exhaustion');
  clock.now += 60_000;
  expect(breaker.gate(60_000).probe).toBe(true);
  breaker.record('other');
  expect(breaker.snapshot().state).toBe('closed');
});

test('breaker probe lease re-opens the slot after an unsettled probe', () => {
  const clock = { now: 1_000_000 };
  const { breaker } = quietBreaker(clock);
  breaker.record('exhaustion');
  clock.now += 60_000;
  expect(breaker.gate(60_000).probe).toBe(true);
  // No record(): the probe was preempted. Inside the lease it short-circuits.
  clock.now += 1_000;
  expect(breaker.gate(60_000).allow).toBe(false);
  // After a cooldown window the slot re-opens instead of wedging shut.
  clock.now += 60_000;
  expect(breaker.gate(60_000)).toMatchObject({ allow: true, probe: true });
});

// --- ladder provider ---

test('primary win spends exactly the primary call', async () => {
  const primary = fakeProvider({ value: { reply: 'hi' } });
  const l1 = fakeProvider(WA(WORKERS_AI_GEMMA_4_MODEL));
  const l2 = fakeProvider(GROQ);
  const { ladder } = ladderOf(primary, [l1], [l2]);
  const value = await ladder.call('infer', {}, 1, 0);
  expect(value).toEqual({ reply: 'hi' });
  expect(primary.calls).toHaveLength(1);
  expect(l1.calls).toHaveLength(0);
  expect(l2.calls).toHaveLength(0);
  expect(ladder.lastLadderTrace).toEqual([
    { rung: 'primary', provider: primary.provider, model: primary.model, ok: true, tries: 1, durationMs: expect.any(Number), inputTokens: 5, outputTokens: 2 },
  ]);
  expect(ladder.lastRung).toEqual({ provider: primary.provider, model: primary.model });
  expect(ladderMetricsSnapshot()).toMatchObject({ passes: 1, primaryWins: 1, l1Wins: 0, l2Wins: 0 });
});

test('per-model primary failure falls through to an L1 win', async () => {
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l1 = fakeProvider({ ...WA(WORKERS_AI_GEMMA_4_MODEL), value: { reply: 'l1' } });
  const { ladder, breaker } = ladderOf(primary, [l1], []);
  const value = await ladder.call('synthesize', {}, 1, 0);
  expect(value).toEqual({ reply: 'l1' });
  expect(ladder.lastLadderTrace.map((a) => [a.rung, a.ok, a.errorCode ?? null])).toEqual([
    ['primary', false, 'PROVIDER_TIMEOUT'],
    ['L1', true, null],
  ]);
  expect(ladder.lastRung).toEqual({ provider: l1.provider, model: l1.model });
  expect(breaker.snapshot().state).toBe('closed');
  expect(ladderMetricsSnapshot()).toMatchObject({ l1Wins: 1, exhausted: 0 });
});

test('account exhaustion skips same-account L1 and jumps to an L2 win', async () => {
  const primary = fakeProvider({ fail: () => new Error('WORKERS_AI_ERROR_4006') });
  const l1 = fakeProvider(WA(WORKERS_AI_GEMMA_4_MODEL));
  const l2 = fakeProvider({ ...GROQ, value: { reply: 'l2' } });
  const { ladder, breaker } = ladderOf(primary, [l1], [l2]);
  const value = await ladder.call('infer', {}, 1, 0);
  expect(value).toEqual({ reply: 'l2' });
  expect(primary.calls).toHaveLength(1);
  expect(l1.calls).toHaveLength(0);
  expect(l2.calls).toHaveLength(1);
  expect(ladder.lastLadderTrace).toMatchObject([
    { rung: 'primary', ok: false, errorCode: 'WORKERS_AI_ERROR_4006' },
    { rung: 'L1', skipped: true, skipReason: 'account-exhaustion' },
    { rung: 'L2', ok: true },
  ]);
  expect(breaker.snapshot()).toMatchObject({ state: 'open', opens: 1 });
  expect(ladderMetricsSnapshot()).toMatchObject({ l2Wins: 1 });
});

test('open breaker short-circuits the whole pass to L2 without attempts', async () => {
  const primary = fakeProvider({ fail: () => new Error('WORKERS_AI_ERROR_4006') });
  const l1 = fakeProvider(WA(WORKERS_AI_GEMMA_4_MODEL));
  const l2 = fakeProvider({ ...GROQ, value: { reply: 'l2' } });
  const { ladder, breaker } = ladderOf(primary, [l1], [l2]);
  breaker.record('exhaustion');
  const value = await ladder.call('infer', {}, 1, 0);
  expect(value).toEqual({ reply: 'l2' });
  expect(primary.calls).toHaveLength(0);
  expect(l1.calls).toHaveLength(0);
  expect(ladder.lastLadderTrace).toMatchObject([
    { rung: 'primary', skipped: true, skipReason: 'breaker-open' },
    { rung: 'L1', skipped: true, skipReason: 'breaker-open' },
    { rung: 'L2', ok: true },
  ]);
});

test('total exhaustion rethrows the last error unchanged', async () => {
  const last = new Error('GROQ_HTTP_500');
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l1 = fakeProvider({ ...WA(), fail: () => new Error('WORKERS_AI_HTTP_500') });
  const l2 = fakeProvider({ ...GROQ, fail: () => last });
  const { ladder } = ladderOf(primary, [l1], [l2]);
  const seen = await ladder.call('infer', {}, 1, 0).then(() => null, (e: unknown) => e);
  expect(seen).toBe(last);
  expect(ladderMetricsSnapshot()).toMatchObject({ passes: 1, exhausted: 1 });
});

test('no L2 keys means L1 then an explicit no-delegates skip', async () => {
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l1 = fakeProvider({ ...WA(), fail: () => new Error('WORKERS_AI_HTTP_500') });
  const { ladder } = ladderOf(primary, [l1], []);
  await expect(ladder.call('infer', {}, 1, 0)).rejects.toThrow('WORKERS_AI_HTTP_500');
  expect(ladder.lastLadderTrace).toMatchObject([
    { rung: 'primary', ok: false },
    { rung: 'L1', ok: false },
    { rung: 'L2', skipped: true, skipReason: 'no-delegates' },
  ]);
});

test('every rung short-circuited fails fast with the breaker evidence', async () => {
  const primary = fakeProvider({ fail: () => new Error('WORKERS_AI_ERROR_4006') });
  const { ladder, breaker } = ladderOf(primary, [], []);
  breaker.record('exhaustion', 'WORKERS_AI_ERROR_4006');
  const started = Date.now();
  await expect(ladder.call('infer', {}, 1, 0)).rejects.toThrow('WORKERS_AI_ERROR_4006');
  expect(Date.now() - started).toBeLessThan(5000);
  expect(primary.calls).toHaveLength(0);
});

test('kill-switched rungs are skipped explicitly, order is honored', async () => {
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l1 = fakeProvider({ ...WA(), value: { reply: 'l1' } });
  const l2 = fakeProvider({ ...GROQ, value: { reply: 'l2' } });
  const switched = ladderOf(primary, [l1], [l2], { FALLBACK_L1: '0' });
  expect(await switched.ladder.call('infer', {}, 1, 0)).toEqual({ reply: 'l2' });
  expect(l1.calls).toHaveLength(0);
  expect(switched.ladder.lastLadderTrace).toMatchObject([{ rung: 'primary', ok: false }, { rung: 'L1', skipped: true, skipReason: 'kill-switch' }, { rung: 'L2', ok: true }]);
  const order: string[] = [];
  const p2 = fakeProvider({ fail: () => { order.push('primary'); return new Error('PROVIDER_TIMEOUT'); } });
  const a2 = fakeProvider({ ...WA(), fail: () => { order.push('L1'); return new Error('WORKERS_AI_HTTP_500'); } });
  const b2 = fakeProvider({ ...GROQ, value: { reply: 'l2' }, fail: () => { order.push('L2'); return false; } });
  const { ladder } = ladderOf(p2, [a2], [b2], { FALLBACK_ORDER: 'L2,L1' });
  expect(await ladder.call('infer', {}, 1, 0)).toEqual({ reply: 'l2' });
  expect(order).toEqual(['primary', 'L2']);
});

test('per-rung attempts retry the rung before moving on', async () => {
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l1 = fakeProvider({ ...WA(), value: { reply: 'l1' }, fail: (n) => (n === 1 ? new Error('WORKERS_AI_HTTP_500') : false) });
  const { ladder } = ladderOf(primary, [l1], [], { FALLBACK_L1_ATTEMPTS: '2' });
  expect(await ladder.call('infer', {}, 1, 0)).toEqual({ reply: 'l1' });
  expect(l1.calls).toHaveLength(2);
  expect(ladder.lastLadderTrace).toMatchObject([{ rung: 'primary', ok: false }, { rung: 'L1', ok: true, tries: 2 }]);
});

test('spent turn budget skips rungs without starting attempts', async () => {
  const primary = fakeProvider({ value: { reply: 'late' } });
  const { ladder } = ladderOf(primary, [], []);
  ladder.setLadderContext({ deadline: () => Date.now() - 1 });
  await expect(ladder.call('infer', {}, 1, 0)).rejects.toThrow('TURN_TIME_BUDGET_EXHAUSTED');
  expect(primary.calls).toHaveLength(0);
  expect(ladder.lastLadderTrace).toMatchObject([
    { rung: 'primary', skipped: true, skipReason: 'budget' },
    { rung: 'L1', skipped: true, skipReason: 'no-delegates' },
    { rung: 'L2', skipped: true, skipReason: 'no-delegates' },
  ]);
  expect(ladderMetricsSnapshot().budgetSkips).toBeGreaterThan(0);
});

test('a slow primary falls through to L1 on the tail budget, not the turn budget', async () => {
  // Never-resolving primary (FLK-35): the old 1500ms-resolving variant raced
  // two timers (1500ms answer vs 1000ms tail cap) and dangled a resolve past
  // the test. One timer can only fire one way: the tail cap moves on.
  const primary: any = { ...fakeProvider(), call: () => new Promise(() => {}) };
  const l1 = fakeProvider({ value: { reply: 'fast' } });
  const { ladder } = ladderOf(primary, [l1], [], { FALLBACK_PRIMARY_TAIL_MS: '1000' });
  ladder.setLadderContext({ deadline: () => Date.now() + 60_000 });
  const started = Date.now();
  await expect(ladder.call('infer', {}, 1, 0)).resolves.toEqual({ reply: 'fast' });
  // The stalled primary never gets to win: the 1000ms tail cap moves on.
  expect(Date.now() - started).toBeLessThan(5000);
  expect(ladder.lastLadderTrace).toMatchObject([
    { rung: 'primary', ok: false, errorCode: 'PRIMARY_TAIL_TIMEOUT' },
    { rung: 'L1', ok: true },
  ]);
});

test('a primary inside the tail budget wins without fallthrough', async () => {
  const primary = fakeProvider({ value: { reply: 'quick' } });
  const l1 = fakeProvider({ value: { reply: 'unused' } });
  const { ladder } = ladderOf(primary, [l1], [], { FALLBACK_PRIMARY_TAIL_MS: '30' });
  ladder.setLadderContext({ deadline: () => Date.now() + 60_000 });
  await expect(ladder.call('infer', {}, 1, 0)).resolves.toEqual({ reply: 'quick' });
  expect(l1.calls).toHaveLength(0);
  expect(ladder.lastLadderTrace).toMatchObject([{ rung: 'primary', ok: true }]);
});

test('a hung rung races the remaining budget instead of multiplying timeouts', async () => {
  const primary: any = { ...fakeProvider(), call: () => new Promise(() => {}) };
  const { ladder } = ladderOf(primary, [], [], { FALLBACK_MIN_RUNG_MS: '0' });
  ladder.setLadderContext({ deadline: () => Date.now() + 40 });
  const started = Date.now();
  await expect(ladder.call('infer', {}, 1, 0)).rejects.toThrow('TURN_TIME_BUDGET_EXHAUSTED');
  // The 60s provider timeout never gets to run: the race caps the pass.
  expect(Date.now() - started).toBeLessThan(5000);
});

test('L2 attempts land on the turn meter without double-counting Workers AI', async () => {
  const meter = new TurnAiMeter();
  const primary = fakeProvider({ fail: () => new Error('PROVIDER_TIMEOUT') });
  const l2 = fakeProvider({ ...GROQ, value: { reply: 'l2' } });
  const { ladder } = ladderOf(primary, [], [l2]);
  ladder.aiMeter = meter;
  expect(primary.aiMeter).toBe(meter);
  expect(l2.aiMeter).toBe(meter);
  await ladder.call('infer', {}, 1, 0);
  const snapshot = meter.snapshot();
  // The primary Workers AI failure is the choke point's record (scripted
  // delegates never call it); the ladder records only the gateway rung.
  expect(snapshot.calls).toBe(1);
  expect(snapshot.byModel[GROQ_QWEN_27B_MODEL]).toEqual({ calls: 1, inputTokens: 5, outputTokens: 2 });
});

test('primary gateway attempts are metered too (they never touch the choke point)', async () => {
  const meter = new TurnAiMeter();
  const primary = fakeProvider({ ...GOOGLE, value: { reply: 'p' } });
  const { ladder } = ladderOf(primary, [], []);
  ladder.aiMeter = meter;
  await ladder.call('infer', {}, 1, 0);
  expect(meter.snapshot().byModel[GEMINI_3_5_FLASH_LITE_MODEL]).toEqual({ calls: 1, inputTokens: 5, outputTokens: 2 });
});

test('failed L2 attempts record their mapped code on the meter', async () => {
  const meter = new TurnAiMeter();
  const primary = fakeProvider({ value: { reply: 'p' }, fail: () => new Error('PROVIDER_TIMEOUT') });
  const l2 = fakeProvider({ ...GROQ, fail: () => new Error('GROQ_HTTP_500') });
  const { ladder } = ladderOf(primary, [], [l2]);
  ladder.aiMeter = meter;
  await expect(ladder.call('infer', {}, 1, 0)).rejects.toThrow('GROQ_HTTP_500');
  expect(meter.snapshot()).toMatchObject({ calls: 1, failed: 1, errors: { GROQ_HTTP_500: 1 } });
});

test('ladder describe reports rungs without key material', () => {
  const primary = fakeProvider();
  const l1 = fakeProvider(WA(WORKERS_AI_GEMMA_4_MODEL));
  const l2 = fakeProvider(GROQ);
  const { ladder } = ladderOf(primary, [l1], [l2]);
  const description = ladder.describe();
  expect(description.primary).toContain(WORKERS_AI_MODEL);
  expect(description.l1).toEqual([`cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`]);
  expect(description.l2).toEqual([`cloudflare-ai-gateway/groq:${GROQ_QWEN_27B_MODEL}`]);
  expect(JSON.stringify(description)).not.toContain('gsk-');
});

// --- builder ---

const gatewayAi = () => ({ run: async () => ({}), gateway: () => ({}) }) as any;

test('FALLBACK_LADDER=0 returns the bare primary provider', () => {
  const bare = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, { AI: gatewayAi(), FALLBACK_LADDER: '0' });
  expect(bare).toBeInstanceOf(WorkersAiProvider);
  expect('setLadderContext' in bare).toBe(false);
});

test('workers-ai primary gets the alternate model as L1 and no L2 without keys', () => {
  const ladder = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, { AI: { run: async () => ({}) } }) as LadderReasoningProvider;
  expect(ladder).toBeInstanceOf(LadderReasoningProvider);
  expect(ladder.provider).toBe('cloudflare-workers-ai');
  expect(ladder.model).toBe(WORKERS_AI_MODEL);
  expect(ladder.describe()).toEqual({
    primary: `cloudflare-workers-ai:${WORKERS_AI_MODEL}`,
    l1: [`cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`],
    l2: [],
  });
});

test('gateway primary excludes its own kind from L2 and keeps keyed alternates', () => {
  const ladder = liveReasoningProvider(
    { provider: { kind: 'google' } },
    { AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', GROQ_API_KEY: 'synthetic-groq' },
  ) as LadderReasoningProvider;
  const description = ladder.describe();
  expect(description.primary).toContain(GEMINI_3_5_FLASH_LITE_MODEL);
  expect(description.l1).toEqual([
    `cloudflare-workers-ai:${WORKERS_AI_MODEL}`,
    `cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`,
  ]);
  // Own kind excluded even though its key is configured; groq kept.
  expect(description.l2).toEqual([`cloudflare-ai-gateway/groq:${GROQ_QWEN_27B_MODEL}`]);
});

test('cerebras qwen takes the first L1 slot when keyed, skipped without it', () => {
  const keyed = liveReasoningProvider(
    { provider: { kind: 'groq' } },
    { AI: gatewayAi(), GROQ_API_KEY: 'synthetic-groq', CEREBRAS_API_KEY: 'synthetic-cerebras' },
  ) as LadderReasoningProvider;
  expect(keyed.describe().l1).toEqual([
    `cloudflare-ai-gateway/cerebras:${CEREBRAS_QWEN_3_8_27B_MODEL}`,
    `cloudflare-workers-ai:${WORKERS_AI_MODEL}`,
    `cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`,
  ]);
  const keyless = liveReasoningProvider(
    { provider: { kind: 'groq' } },
    { AI: gatewayAi(), GROQ_API_KEY: 'synthetic-groq' },
  ) as LadderReasoningProvider;
  expect(keyless.describe().l1).toEqual([
    `cloudflare-workers-ai:${WORKERS_AI_MODEL}`,
    `cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`,
  ]);
  expect(WORKERS_AI_MODEL).not.toBe('@cf/nvidia/nemotron-3-120b-a12b');
  const killed = liveReasoningProvider(
    { provider: { kind: 'groq' } },
    { AI: gatewayAi(), GROQ_API_KEY: 'synthetic-groq', CEREBRAS_API_KEY: 'synthetic-cerebras', FALLBACK_L1: 'off' },
  ) as LadderReasoningProvider;
  expect(killed.describe().l1).toEqual([]);
});

test('direct OpenAI-compatible L2 rungs arm per key, skip without it', () => {
  const keyed = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } },
    { AI: { run: async () => ({}) }, REGOLO: 'synthetic-regolo', FALLBACK_L2_PROVIDERS: 'regolo,freemodel' },
  ) as LadderReasoningProvider;
  // regolo armed (direct, no gateway needed); freemodel skipped (no key).
  expect(keyed.describe().l2).toEqual([`byok/openai-compat:${REGOLO_MODEL}`]);
  const both = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } },
    { AI: { run: async () => ({}) }, REGOLO: 'synthetic-regolo', FREEMODEL: 'synthetic-fm', FALLBACK_L2_PROVIDERS: 'freemodel,regolo' },
  ) as LadderReasoningProvider;
  expect(both.describe().l2).toEqual([
    `byok/openai-compat:${FREEMODEL_MODEL}`,
    `byok/openai-compat:${REGOLO_MODEL}`,
  ]);
  expect(JSON.stringify(both.describe())).not.toContain('synthetic-');
  const vireonix = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } },
    { AI: { run: async () => ({}) }, VIREONIX_API_KEY: 'synthetic-vireonix', FALLBACK_L2_PROVIDERS: 'vireonix' },
  ) as LadderReasoningProvider;
  expect(vireonix.describe().l2).toEqual([`byok/openai-compat:${VIREONIX_MODEL}`]);
  // Keyless rung: arms without a key (free no-auth API), unlike keyed rungs.
  const keyless = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } },
    { AI: { run: async () => ({}) }, FALLBACK_L2_PROVIDERS: 'vireonix' },
  ) as LadderReasoningProvider;
  expect(keyless.describe().l2).toEqual([`byok/openai-compat:${VIREONIX_MODEL}`]);
});

test('L2 honors provider allowlist order and per-layer kill switches', () => {
  const env = { AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', GROQ_API_KEY: 'synthetic-groq' };
  const ordered = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, { ...env, FALLBACK_L2_PROVIDERS: 'google,groq' }) as LadderReasoningProvider;
  expect(ordered.describe().l2).toEqual([
    `cloudflare-ai-gateway/google-ai-studio:${GEMINI_3_5_FLASH_LITE_MODEL}`,
    `cloudflare-ai-gateway/groq:${GROQ_QWEN_27B_MODEL}`,
  ]);
  const noL1 = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, { ...env, FALLBACK_L1: 'off' }) as LadderReasoningProvider;
  expect(noL1.describe().l1).toEqual([]);
  expect(noL1.describe().l2).toHaveLength(2);
  const noL2 = liveReasoningProvider({ provider: { kind: 'workers-ai' } }, { ...env, FALLBACK_L2: 'no' }) as LadderReasoningProvider;
  expect(noL2.describe().l2).toEqual([]);
});

test('explicit L1 models override the auto alternate; unknown models fail fast', () => {
  const explicit = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } }, { AI: { run: async () => ({}) }, FALLBACK_L1_MODELS: WORKERS_AI_GEMMA_4_MODEL },
  ) as LadderReasoningProvider;
  expect(explicit.describe().l1).toEqual([`cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`]);
  expect(() => liveReasoningProvider(
    { provider: { kind: 'workers-ai' } }, { AI: { run: async () => ({}) }, FALLBACK_L1_MODELS: '@cf/bogus/model' },
  )).toThrow('WORKERS_AI_MODEL_REJECTED');
});

test('google-direct primary arms nemotron, groq, gemma in order', () => {
  const ladder = liveReasoningProvider(
    { provider: { kind: 'google-direct' } },
    {
      AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', GROQ_API_KEY: 'synthetic-groq',
      FALLBACK_L1_MODELS: WORKERS_AI_MODEL,
      FALLBACK_L2_PROVIDERS: 'groq,workers-ai',
      FALLBACK_L2_WORKERS_AI_MODELS: WORKERS_AI_GEMMA_4_MODEL,
    },
  ) as LadderReasoningProvider;
  expect(ladder.describe()).toEqual({
    primary: `google-direct:${GEMINI_3_5_FLASH_LITE_MODEL}`,
    l1: [`cloudflare-workers-ai:${WORKERS_AI_MODEL}`],
    l2: [`cloudflare-ai-gateway/groq:${GROQ_QWEN_27B_MODEL}`, `cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`],
  });
});

test('missing groq key skips just the groq rung, gemma still armed', () => {
  const ladder = liveReasoningProvider(
    { provider: { kind: 'google-direct' } },
    {
      AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google',
      FALLBACK_L1_MODELS: WORKERS_AI_MODEL,
      FALLBACK_L2_PROVIDERS: 'groq,workers-ai',
      FALLBACK_L2_WORKERS_AI_MODELS: WORKERS_AI_GEMMA_4_MODEL,
    },
  ) as LadderReasoningProvider;
  expect(ladder.describe().l2).toEqual([`cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`]);
});

test('gateway google and google-direct are sibling rungs, never self-excluded', () => {
  const viaGateway = liveReasoningProvider(
    { provider: { kind: 'google' } },
    { AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', FALLBACK_L2_PROVIDERS: 'google-direct' },
  ) as LadderReasoningProvider;
  expect(viaGateway.describe().l2).toEqual([`google-direct:${GEMINI_3_5_FLASH_LITE_MODEL}`]);
  const viaDirect = liveReasoningProvider(
    { provider: { kind: 'google-direct' } },
    { AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', FALLBACK_L2_PROVIDERS: 'google' },
  ) as LadderReasoningProvider;
  expect(viaDirect.describe().l2).toEqual([`cloudflare-ai-gateway/google-ai-studio:${GEMINI_3_5_FLASH_LITE_MODEL}`]);
});

test('L2 workers-ai entries exclude the primary model and reject unknown models', () => {
  const ladder = liveReasoningProvider(
    { provider: { kind: 'workers-ai' } },
    { AI: gatewayAi(), FALLBACK_L2_PROVIDERS: 'workers-ai', FALLBACK_L2_WORKERS_AI_MODELS: `${WORKERS_AI_MODEL},${WORKERS_AI_GEMMA_4_MODEL}` },
  ) as LadderReasoningProvider;
  expect(ladder.describe().l2).toEqual([`cloudflare-workers-ai:${WORKERS_AI_GEMMA_4_MODEL}`]);
  expect(() => liveReasoningProvider(
    { provider: { kind: 'google-direct' } },
    { AI: gatewayAi(), GOOGLE_API_KEY: 'synthetic-google', FALLBACK_L2_PROVIDERS: 'workers-ai', FALLBACK_L2_WORKERS_AI_MODELS: '@cf/bogus/model' },
  )).toThrow('WORKERS_AI_MODEL_REJECTED');
});

test('direct-transport failures stay in the availability class', () => {
  expect(isAvailabilityFailure('GOOGLE_DIRECT_NETWORK_ERROR')).toBe(true);
});

// --- turn logging and metrics ---

test('ladder turn log always fires on fallback, samples quiet passes', () => {
  const { lines, restore } = captureLogs();
  try {
    maybeLogLadderTurn({ turnId: 1, engaged: true, rungs: ['primary:fail', 'L2:ok'], ok: true, unavailable: false, degraded: false }, () => 0.999);
    maybeLogLadderTurn({ turnId: 2, engaged: false, rungs: ['primary:ok'], ok: true, unavailable: true, degraded: false }, () => 0.999);
    maybeLogLadderTurn({ turnId: 3, engaged: false, rungs: ['primary:ok'], ok: true, unavailable: false, degraded: true }, () => 0.999);
    maybeLogLadderTurn({ turnId: 4, engaged: false, rungs: ['primary:ok'], ok: true, unavailable: false, degraded: false }, () => 0.999);
    maybeLogLadderTurn({ turnId: 5, engaged: false, rungs: ['primary:ok'], ok: true, unavailable: false, degraded: false }, () => 0);
    expect(lines).toHaveLength(4);
    expect(lines.map((line) => JSON.parse(line).turnId)).toEqual([1, 2, 3, 5]);
    expect(JSON.parse(lines[1]).level).toBe('warn');
  } finally {
    restore();
  }
});

test('turn accounting counts unavailable and degraded turns', () => {
  recordLadderTurn({ unavailable: true, degraded: true });
  recordLadderTurn({ unavailable: false, degraded: false });
  expect(ladderMetricsSnapshot()).toMatchObject({ unavailableTurns: 1, degradedTurns: 1 });
});

// --- runtime L4 + turn stamping ---

function runtimeWith(provider: any, integrations?: any): any {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  const runtime = new Runtime(
    { ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any,
    provider, { mode: 'local-live' } as any, undefined, undefined, integrations,
  ) as any;
  runtime.reset();
  return runtime;
}

const ladderShaped = (call: (operation: string, input: any) => Promise<any>): any => {
  const provider: any = {
    provider: 'cloudflare-workers-ai', model: WORKERS_AI_MODEL,
    lastUsage: null, lastExchange: null, aiMeter: null, lastRung: null, context: null,
    setLadderContext(context: any) { provider.context = context; },
    call,
  };
  return provider;
};

test('L4 converts availability failures to explicit unavailable, code preserved', () => {
  const runtime = runtimeWith(ladderShaped(async () => ({})));
  const turn: any = {};
  runtime.failTurn(turn, 'WORKERS_AI_ERROR_4006');
  expect(turn.failure).toBe('WORKERS_AI_ERROR_4006');
  expect(turn.unavailable).toBe(true);
  expect(turn.turnOutput).toEqual({ conversationalText: L4_UNAVAILABLE_REPLY, conversationalTextGenerator: 'ladder:L4' });
  expect(turn.turnOutput.conversationalText).toContain('temporarily unavailable');
});

test('L4 never fires for verdicts, nor without a wired ladder', () => {
  const ladder = runtimeWith(ladderShaped(async () => ({})));
  const verdict: any = {};
  ladder.failTurn(verdict, 'REASONING_SCHEMA_INVALID');
  expect(verdict).toEqual({ failure: 'REASONING_SCHEMA_INVALID', turnOutput: { conversationalText: "I couldn't complete that request." } });
  const bare = runtimeWith({ provider: 'p', model: 'm', call: async () => ({}) });
  const legacy: any = {};
  bare.failTurn(legacy, 'WORKERS_AI_ERROR_4006');
  expect(legacy.unavailable).toBeUndefined();
  expect(legacy.turnOutput.conversationalText).toBe("I couldn't complete that request.");
});

test('turn stamping attaches the attempt log, DEGRADED flag, and recall exemption', () => {
  const integrations: any = { moderate: async () => {}, degradedThisTurn: { reason: 'fast-ner-exhausted', lanes: ['input', 'output'] } };
  const runtime = runtimeWith(ladderShaped(async () => ({})), integrations);
  runtime.ladderTraces.push({ rung: 'primary', provider: 'p', model: 'm', ok: false, tries: 1, errorCode: 'WORKERS_AI_ERROR_4006' });
  const turn: any = { turnId: 3 };
  runtime.stampLadderTurn(turn);
  expect(turn.ladderAttempts).toHaveLength(1);
  expect(turn.degradedTrust).toEqual({ degraded: true, reason: 'fast-ner-exhausted', lanes: ['input', 'output'] });
  expect(turn.trustRecallExemption).toMatchObject({ exempt: true, reason: 'DEGRADED_DETERMINISTIC_ONLY' });
  expect(turn.warnings).toContain('TRUST_RECALL_EXEMPT:DEGRADED_DETERMINISTIC_ONLY');
});

test('turn stamping stays silent on full-fidelity turns without a ladder', () => {
  const runtime = runtimeWith({ provider: 'p', model: 'm', call: async () => ({}) });
  const turn: any = { turnId: 4 };
  runtime.stampLadderTurn(turn);
  expect(turn).toEqual({ turnId: 4 });
});

test('ladder report counts the turn and logs engaged passes', () => {
  const integrations: any = { moderate: async () => {}, degradedThisTurn: { reason: 'breaker-open', lanes: ['input'] } };
  const runtime = runtimeWith(ladderShaped(async () => ({})), integrations);
  runtime.ladderTraces.push(
    { rung: 'primary', provider: 'p', model: 'm', ok: false, tries: 1, errorCode: 'WORKERS_AI_ERROR_4006' },
    { rung: 'L2', provider: 'g', model: 'n', ok: true, tries: 1 },
  );
  const turn: any = { turnId: 5 };
  runtime.stampLadderTurn(turn);
  turn.unavailable = true;
  const { lines, restore } = captureLogs();
  try {
    runtime.reportLadder(turn);
  } finally {
    restore();
  }
  expect(ladderMetricsSnapshot()).toMatchObject({ unavailableTurns: 1, degradedTurns: 1 });
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0])).toMatchObject({ event: 'fallback_ladder', turnId: 5, engaged: true, unavailable: true, degraded: true });
});

test('model calls install the ladder deadline and attribute the winning rung', async () => {
  const provider = ladderShaped(async () => {
    provider.lastRung = { provider: GROQ.provider, model: GROQ.model };
    return { topicCandidates: [{ topicId: 't', selfScore: 1 }], slotOps: [], flags: { needsClarification: false, language: 'en' } };
  });
  const runtime = runtimeWith(provider);
  expect(typeof provider.context?.deadline).toBe('function');
  const remaining = provider.context.deadline() - Date.now();
  expect(remaining).toBeGreaterThan(0);
  expect(remaining).toBeLessThanOrEqual(60_000);
  await runtime.modelCall('infer', {}, 1, 0);
  expect(runtime.modelRecords).toHaveLength(1);
  expect(runtime.modelRecords[0]).toMatchObject({ status: 'SUCCESS', provider: GROQ.provider, model: GROQ.model });
});

// --- L3 degraded trust ---

const nerSession = (patch: Record<string, unknown> = {}): Session =>
  ({ id: 'ladder-ner', tenant: 'ladder-tenant', integrations: integrationSettings(patch) }) as Session;

test('fast NER disabled: server NER authoritative, model never attempted', async () => {
  let runs = 0;
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: {
      async detect(chunk: string, _options: any) {
        const spans: any[] = [];
        const name = chunk.indexOf('Ada Lovelace');
        if (name !== -1) spans.push({ text: 'Ada Lovelace', type: 'PERSON', start: name, end: name + 12 });
        const dob = chunk.indexOf('1990-04-12');
        if (dob !== -1) spans.push({ text: '1990-04-12', type: 'DOB', start: dob, end: dob + 10 });
        return { spans, count: spans.length };
      },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
    AI: { async run(): Promise<never> { runs++; throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  const s = nerSession({ trustAllowDegraded: true });
  pipe.begin(s, Date.now() + 60_000);
  const out = await pipe.protect(s, { msg: 'Call Ada Lovelace, DOB: 1990-04-12' }, 'input');
  expect(runs).toBe(0);
  expect(out.msg).not.toContain('Ada Lovelace');
  expect(out.msg).not.toContain('1990-04-12');
  expect(s.piiMap!.length).toBe(2);
  expect(pipe.degradedThisTurn).toBeNull();
});

test('breaker state no longer affects detection: server NER always authoritative', async () => {
  let runs = 0;
  let detects = 0;
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: {
      async detect(chunk: string, _options: any) {
        detects++;
        const dob = chunk.indexOf('1990-04-12');
        return dob === -1 ? { spans: [], count: 0 } : { spans: [{ text: '1990-04-12', type: 'DOB', start: dob, end: dob + 10 }], count: 1 };
      },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
    AI: { async run(): Promise<never> { runs++; throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  workersAiBreaker().record('exhaustion');
  const s = nerSession({ trustAllowDegraded: true });
  pipe.begin(s, Date.now() + 60_000);
  const out = await pipe.protect(s, { msg: 'DOB: 1990-04-12' }, 'input');
  expect(runs).toBe(0);
  expect(detects).toBe(1);
  expect(out.msg).not.toContain('1990-04-12');
  expect(s.piiMap!.length).toBe(1);
  expect(pipe.degradedThisTurn).toBeNull();
});

test('server NER failure fails closed without any model fallback', async () => {
  let runs = 0;
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: {
      async detect(_chunk: string, _options: any) {
        throw new Error('TRUST_STUB_UNAVAILABLE');
      },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
    AI: { async run(): Promise<never> { runs++; throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  const s = nerSession({});
  pipe.begin(s, Date.now() + 60_000);
  await expect(pipe.protect(s, { msg: 'Call Ada Lovelace' }, 'input')).rejects.toThrow('TRUST_DETECTION_UNAVAILABLE');
  expect(runs).toBe(0);
  expect(pipe.degradedThisTurn).toBeNull();
  expect(s.piiMap ?? []).toEqual([]);
});

test('degraded detection fails closed when deterministic layers fail', async () => {
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: {
      async detect() { throw new Error('TRUST_STUB_UNAVAILABLE'); },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
    AI: { async run() { throw { code: 4006 }; } },
  } as any);
  const s = nerSession({ trustAllowDegraded: true });
  pipe.begin(s, Date.now() + 60_000);
  // Nothing passes through unprotected: the error propagates, nothing masked.
  await expect(pipe.protect(s, { msg: 'Call Ada Lovelace' }, 'input')).rejects.toThrow('TRUST_DETECTION_UNAVAILABLE');
  expect(s.piiMap ?? []).toEqual([]);
});

test('legacy path leaves the breaker closed and never touches the model', async () => {
  let runs = 0;
  const pipe = new IntegrationPipeline({
    TRUST_LAYER: {
      async detect(_chunk: string, _options: any) {
        return { spans: [], count: 0 };
      },
      async moderate() { return { safe: true, action: 'allow' }; },
    },
    AI: { async run(): Promise<never> { runs++; throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); } },
  } as any);
  const s = nerSession({ trustAllowDegraded: true });
  pipe.begin(s, Date.now() + 60_000);
  const out = await pipe.protect(s, { msg: 'nothing sensitive here' }, 'input');
  expect(out).toEqual({ msg: 'nothing sensitive here' });
  expect(runs).toBe(0);
  expect(workersAiBreaker().snapshot().state).toBe('closed');
  expect(pipe.degradedThisTurn).toBeNull();
});

test('FALLBACK_L3=0 and the master switch both force the fail-closed path', async () => {
  for (const env of [{ FALLBACK_L3: '0' }, { FALLBACK_LADDER: 'off' }]) {
    const pipe = new IntegrationPipeline({
      TRUST_LAYER: {
        async detect(_chunk: string, options: any) {
          if (options?.useLlama) throw new Error('TRUST_STUB_UNAVAILABLE');
          return { spans: [], count: 0 };
        },
        async moderate() { return { safe: true, action: 'allow' }; },
      },
      AI: { async run() { throw { code: 4006 }; } },
      ...env,
    } as any);
    const s = nerSession({ trustAllowDegraded: true });
    pipe.begin(s, Date.now() + 60_000);
    await expect(pipe.protect(s, { msg: 'Call Ada Lovelace' }, 'input')).rejects.toThrow('TRUST_DETECTION_UNAVAILABLE');
    expect(pipe.degradedThisTurn).toBeNull();
    resetWorkersAiBreaker();
  }
});

// --- delayed cross-provider hedge (staging-only experiment) ---

test('hedge is opt-in and parsed from env with clamped delay/ops/lane', () => {
  const off = ladderConfigFromEnv({});
  expect(off.hedge).toEqual({ enabled: false, delayMs: 1500, operations: ['synthesize'], lane: 'l1' });
  const on = ladderConfigFromEnv({
    MODEL_HEDGE: 'on', MODEL_HEDGE_DELAY_MS: '25',
    MODEL_HEDGE_OPERATIONS: 'synthesize,infer', MODEL_HEDGE_LANE: 'l2',
  });
  expect(on.hedge).toEqual({ enabled: true, delayMs: 25, operations: ['synthesize', 'infer'], lane: 'l2' });
  expect(ladderConfigFromEnv({ MODEL_HEDGE: 'yes', MODEL_HEDGE_DELAY_MS: '999999' }).hedge.delayMs).toBe(30_000);
  expect(ladderConfigFromEnv({ MODEL_HEDGE: '1' }).hedge.enabled).toBe(true);
  expect(ladderConfigFromEnv({ MODEL_HEDGE: 'off' }).hedge.enabled).toBe(false);
});

function delayedProvider(name: string, delayMs: number, value: unknown) {
  const calls: string[] = [];
  const provider: any = {
    provider: name, model: 'm', lastUsage: { inputTokens: 1, outputTokens: 1 }, lastExchange: null, aiMeter: null, calls,
    call: async () => {
      calls.push(name);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return value;
    },
  };
  return provider;
}

test('hedge wins when primary stalls; winner telemetry and metrics follow the raw winner', async () => {
  const primary = delayedProvider('primary', 300, { lane: 'primary' });
  const hedge = delayedProvider('hedge', 5, { lane: 'hedge' });
  const { ladder } = ladderOf(primary, [], [hedge], {
    MODEL_HEDGE: 'on', MODEL_HEDGE_DELAY_MS: '20', MODEL_HEDGE_LANE: 'l2', FALLBACK_MIN_RUNG_MS: '0',
  });
  ladder.setLadderContext({ deadline: () => Date.now() + 5_000 });
  const value = await ladder.call('synthesize', {}, 1, 0);
  expect(value).toEqual({ lane: 'hedge' });
  expect(ladder.lastRung?.provider).toBe('hedge');
  expect(ladder.lastLadderTrace.some((a) => a.hedge === true)).toBe(true);
  expect(ladderMetricsSnapshot().hedgeWins).toBe(1);
  expect(ladderMetricsSnapshot().primaryWins).toBe(0);
});

// Timer-lifecycle spy (FLK-35): proves hedge cancellation/disablement by
// observing schedule/clear calls instead of sleeping past wall-clock delays.
// Hedge timers are identified by their configured delay, unique within each
// test (provider and budget timers use different delays); the scheduled()
// count pins that identification — a collision fails loudly, never vacuously.
function spyHedgeTimers(hedgeDelayMs: number) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let scheduled = 0;
  const pending = new Set<unknown>();
  (globalThis as any).setTimeout = ((fn: (...args: any[]) => void, ms?: number, ...rest: any[]) => {
    const timer = realSetTimeout(fn, ms, ...rest);
    if (ms === hedgeDelayMs) { scheduled++; pending.add(timer); }
    return timer;
  }) as typeof setTimeout;
  (globalThis as any).clearTimeout = ((timer: unknown) => {
    pending.delete(timer);
    return realClearTimeout(timer as Parameters<typeof clearTimeout>[0]);
  }) as typeof clearTimeout;
  return {
    scheduled: () => scheduled,
    pending: () => pending.size,
    restore: () => { globalThis.setTimeout = realSetTimeout; globalThis.clearTimeout = realClearTimeout; },
  };
}

test('healthy primary wins and the delayed hedge is cancelled (no duplicate inference)', async () => {
  const primary = delayedProvider('primary', 5, { lane: 'primary' });
  const hedge = delayedProvider('hedge', 5, { lane: 'hedge' });
  // Single source for the config and the spy: the spy identifies the hedge
  // timer by this delay, so they cannot drift apart.
  const HEDGE_DELAY_MS = 200;
  const { ladder } = ladderOf(primary, [], [hedge], {
    MODEL_HEDGE: 'on', MODEL_HEDGE_DELAY_MS: String(HEDGE_DELAY_MS), MODEL_HEDGE_LANE: 'l2', FALLBACK_MIN_RUNG_MS: '0',
  });
  ladder.setLadderContext({ deadline: () => Date.now() + 5_000 });
  const timers = spyHedgeTimers(HEDGE_DELAY_MS);
  try {
    const value = await ladder.call('synthesize', {}, 1, 0);
    expect(value).toEqual({ lane: 'primary' });
    expect(ladderMetricsSnapshot().primaryWins).toBe(1);
    expect(ladderMetricsSnapshot().hedgeWins).toBe(0);
    // Scheduled exactly once, then cleared: cancelled, not merely unfired-yet.
    expect(timers.scheduled()).toBe(1);
    expect(timers.pending()).toBe(0);
    expect(hedge.calls).toEqual([]);
  } finally {
    timers.restore();
  }
});

test('hedge is operation-scoped: non-listed operations use the plain ladder', async () => {
  const primary = delayedProvider('primary', 10, { lane: 'primary' });
  const hedge = delayedProvider('hedge', 5, { lane: 'hedge' });
  // Single source for the config and the spy (see the test above).
  const HEDGE_DELAY_MS = 20;
  const { ladder } = ladderOf(primary, [], [hedge], {
    MODEL_HEDGE: 'on', MODEL_HEDGE_DELAY_MS: String(HEDGE_DELAY_MS), MODEL_HEDGE_OPERATIONS: 'synthesize', FALLBACK_MIN_RUNG_MS: '0',
  });
  ladder.setLadderContext({ deadline: () => Date.now() + 5_000 });
  const timers = spyHedgeTimers(HEDGE_DELAY_MS);
  try {
    expect(await ladder.call('infer', {}, 1, 0)).toEqual({ lane: 'primary' });
    // No hedge timer was ever armed for the non-listed operation — stronger
    // than "didn't fire within 50ms" (which a merely-slow hedge also passes).
    expect(timers.scheduled()).toBe(0);
    expect(hedge.calls).toEqual([]);
  } finally {
    timers.restore();
  }
});

test('fast primary failure still falls through to L1 even with the hedge armed', async () => {
  const primary = delayedProvider('primary', 5, { lane: 'primary' });
  // Primary fails immediately; make its call throw.
  primary.call = async () => { throw new Error('WORKERS_AI_ERROR_5028'); };
  const l1 = delayedProvider('l1', 5, { lane: 'l1' });
  const { ladder } = ladderOf(primary, [l1], [], {
    MODEL_HEDGE: 'on', MODEL_HEDGE_DELAY_MS: '1500', MODEL_HEDGE_LANE: 'l1', FALLBACK_MIN_RUNG_MS: '0',
  });
  ladder.setLadderContext({ deadline: () => Date.now() + 5_000 });
  expect(await ladder.call('synthesize', {}, 1, 0)).toEqual({ lane: 'l1' });
  expect(l1.calls).toEqual(['l1']);
  expect(ladderMetricsSnapshot().l1Wins).toBe(1);
  expect(ladderMetricsSnapshot().hedgeWins).toBe(0);
});
