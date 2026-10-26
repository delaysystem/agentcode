import { expect, test } from 'bun:test';
import { hash } from '../cli/common.ts';
import { Runtime } from '../cli/runtime.ts';

// F6/S3: the turn-input trust gates (moderate + LAYA handoff) must overlap
// instead of running one after the other. moderate() only touches the
// verdict cache and metrics, and handoff() re-scans its own payload
// internally, so neither reads the other's result.
function runtimeFor(integrations: any, policy: any = {}) {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', variables: {}, ...policy },
  };
  const provider = {
    provider: 'trust-parallel-probe', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async () => ({ reply: 'stub' }),
  };
  const store = { save: async () => {}, token: (v: unknown) => 'tok-' + hash(v) };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, store as any, provider as any, { mode: 'local-live' } as any, undefined, undefined, integrations);
  (runtime as any).reset();
  return runtime as any;
}
function sessionFor() {
  const rand = Math.random().toString(36).slice(2);
  return {
    s: { id: 'trust-session', tenant: 'trust-tenant-' + rand, turn: 1, variables: {}, history: [], trace: [], pendingIntents: [], working: {}, activeSubagent: 'a', activeTopic: 't' } as any,
    message: { id: 'm-' + rand, text: 'please hand off to a human ' + rand },
    turn: { turnId: 1, handoffResumed: false, phases: { phase1_intercept: { executed: true, workerMutations: [] } } } as any,
  };
}

test('input moderate and handoff overlap instead of running sequentially', async () => {
  let moderateEntered = false, handoffEntered = false, moderateSawHandoff = false;
  const integrations = {
    moderate: async () => {
      moderateEntered = true;
      // Sequential gates would deadlock this poll: handoff only starts after
      // moderate returns. Parallel gates let handoff start while we wait.
      const deadline = Date.now() + 2000;
      while (!handoffEntered && Date.now() < deadline) await new Promise((r) => setTimeout(r, 1));
      moderateSawHandoff = handoffEntered;
    },
    handoff: async () => { handoffEntered = true; return true; },
  };
  const runtime = runtimeFor(integrations);
  const { s, message, turn } = sessionFor();
  runtime.trace.begin(turn);
  const result = await runtime.executeUser(s, 'owner', message, turn);
  expect(moderateEntered).toBe(true);
  expect(handoffEntered).toBe(true);
  expect(moderateSawHandoff).toBe(true);
  expect(result.turnOutput.conversationalTextGenerator).toBe('laya');
  expect(result.failure).toBeUndefined();
});

test('replaying still skips handoff but still moderates', async () => {
  let moderateCalls = 0, handoffCalls = 0;
  const integrations = {
    moderate: async () => { moderateCalls++; throw new Error('TOXICITY_INPUT_BLOCKED'); },
    handoff: async () => { handoffCalls++; return true; },
  };
  const runtime = runtimeFor(integrations);
  runtime.execution = { replaying: true };
  const { s, message, turn } = sessionFor();
  runtime.trace.begin(turn);
  const result = await runtime.executeUser(s, 'owner', message, turn);
  expect(moderateCalls).toBe(1);
  expect(handoffCalls).toBe(0);
  expect(result.failure).toBe('TOXICITY_INPUT_BLOCKED');
});

test('consent no-send still skips both gates', async () => {
  let moderateCalls = 0, handoffCalls = 0;
  const integrations = {
    moderate: async () => { moderateCalls++; },
    handoff: async () => { handoffCalls++; return true; },
  };
  const runtime = runtimeFor(integrations, { consent: { optOut: 'optOut' } });
  const { s, message, turn } = sessionFor();
  s.variables = { optOut: true };
  runtime.trace.begin(turn);
  const result = await runtime.executeUser(s, 'owner', message, turn);
  expect(moderateCalls).toBe(0);
  expect(handoffCalls).toBe(0);
  expect(result.turnOutput.conversationalTextGenerator).toBe('template:consent-no-send');
});
