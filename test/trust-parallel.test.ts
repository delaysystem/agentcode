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

// Failure-detection bound only (FLK-34): sequential gates would deadlock the
// rendezvous below (moderate waits for a handoff that never starts), so the
// watchdog converts the hang into a named failure. The success path never
// touches a clock: overlap is proven by the gate release, not by timing.
const SEQUENTIAL_GATES_WATCHDOG_MS = 2000;

test('input moderate and handoff overlap instead of running sequentially', async () => {
  let moderateEntered = false, handoffEntered = false;
  let releaseHandoff!: () => void;
  const handoffStarted = new Promise<void>((resolve) => { releaseHandoff = resolve; });
  const integrations = {
    moderate: async () => {
      moderateEntered = true;
      // Parallel gates (Promise.all) start handoff while moderate waits, so
      // the release below fires. Sequential gates deadlock: the watchdog is
      // the only thing that can reject, with a mechanism-naming error.
      await Promise.race([
        handoffStarted,
        new Promise<never>((_, reject) => setTimeout(
          () => reject(new Error('TRUST_GATES_RAN_SEQUENTIALLY')), SEQUENTIAL_GATES_WATCHDOG_MS)),
      ]);
    },
    handoff: async () => { handoffEntered = true; releaseHandoff(); return true; },
  };
  const runtime = runtimeFor(integrations);
  const { s, message, turn } = sessionFor();
  runtime.trace.begin(turn);
  const result = await runtime.executeUser(s, 'owner', message, turn);
  expect(moderateEntered).toBe(true);
  expect(handoffEntered).toBe(true);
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
