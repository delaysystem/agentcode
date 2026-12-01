import { beforeEach, expect, test } from 'bun:test';
import { Runtime, resetSfPrewarmCooldownForTests } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

beforeEach(() => {
  resetSfPrewarmCooldownForTests();
});

const ORG = '00DEc00000oShN3MAK';
const CHANNEL = '0MjEc0000015tWLKAY';

function runtimeFor(actionMode: 'real' | 'console', sfWarmup?: () => any) {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', actionMode, variables: {} },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any,
    { version: 'test-cel' } as any, null as any,
    { provider: 'p', model: 'm', call: async () => ({}) } as any,
    { mode: 'local-live', actionMode } as any,
    undefined, undefined, undefined, undefined, sfWarmup) as any;
  runtime.trace.begin({ kind: 'user-turn', clientInput: 'hi' });
  return runtime;
}
const sfSession = () => ({ tenant: 'tenant-a', id: 'session-1', sfOrg: ORG, sfChannelId: CHANNEL } as any);
// Sync on the span outcome, not on wall time (FLK-37): the span lands
// RUNNING synchronously and flips to SUCCESS/FAILURE when the warmToken
// .then chain settles, within a couple of macrotask yields. The cap only
// bounds failure detection when the outcome never lands (assertions fail).
const FLUSH_YIELDS_CAP = 100;
const flushPrewarm = async (runtime: any) => {
  for (let i = 0; i < FLUSH_YIELDS_CAP; i++) {
    const spans = warmupSpans(runtime);
    if (spans.length > 0 && spans.every((s: any) => s.status !== 'RUNNING')) return;
    await new Promise(resolve => setTimeout(resolve, 0));
  }
};
const warmupSpans = (runtime: any) =>
  (runtime.trace.data?.steps ?? []).filter((s: any) => s.name === 'SF token pre-warm');

test('prewarm fires the token warmup synchronously without awaiting it', () => {
  let calls = 0;
  let resolve!: () => void;
  const gate = new Promise<void>(r => { resolve = r; });
  const runtime = runtimeFor('real', () => ({ warmToken: async (ref: any) => { calls++; expect(ref).toEqual({ teamId: 'tenant-a', orgId: ORG, channelId: CHANNEL }); await gate; } }));
  const returned = runtime.prewarmSfToken(sfSession());
  expect(returned).toBeUndefined();
  expect(calls).toBe(1);
  resolve();
});

test('prewarm resolves the channel itself when the session has none pinned', () => {
  let orgCalls = 0;
  const runtime = runtimeFor('real', () => ({
    warmToken: async () => { throw new Error('must not use the pinned path'); },
    warmTokenForOrg: async (scope: any) => { orgCalls++; expect(scope).toEqual({ teamId: 'tenant-a', orgId: ORG }); },
  }));
  runtime.prewarmSfToken({ ...sfSession(), sfChannelId: undefined });
  expect(orgCalls).toBe(1);
});

test('prewarm records a warmed span on success', async () => {
  const runtime = runtimeFor('real', () => ({ warmToken: async () => {}, warmTokenForOrg: async () => {} }));
  runtime.prewarmSfToken(sfSession());
  await flushPrewarm(runtime);
  const spans = warmupSpans(runtime);
  expect(spans.length).toBe(1);
  expect(spans[0].status).toBe('SUCCESS');
});

test('prewarm swallows slow failures and factory errors: the turn never sees them', async () => {
  const failing = runtimeFor('real', () => ({ warmToken: async () => { throw new Error('SF_WARMUP_TIMEOUT'); }, warmTokenForOrg: async () => {} }));
  expect(() => failing.prewarmSfToken(sfSession())).not.toThrow();
  await flushPrewarm(failing);
  expect(warmupSpans(failing)[0].status).toBe('FAILURE');
  const broken = runtimeFor('real', () => { throw new Error('rpc_caller_key_unconfigured'); });
  expect(() => broken.prewarmSfToken(sfSession())).not.toThrow();
});

test('prewarm skips console mode, missing org, and missing factory', () => {
  let calls = 0;
  const factory = () => ({ warmToken: async () => { calls++; }, warmTokenForOrg: async () => { calls++; } });
  runtimeFor('console', factory).prewarmSfToken(sfSession());
  runtimeFor('real', factory).prewarmSfToken({ ...sfSession(), sfOrg: undefined });
  runtimeFor('real', undefined).prewarmSfToken(sfSession());
  expect(calls).toBe(0);
});

test('prewarm throttles repeated calls for the same org/channel within the 5-minute cooldown', () => {
  let calls = 0;
  const runtime = runtimeFor('real', () => ({ warmToken: async () => { calls++; }, warmTokenForOrg: async () => { calls++; } }));
  runtime.prewarmSfToken(sfSession());
  runtime.prewarmSfToken(sfSession());
  expect(calls).toBe(1);
});
