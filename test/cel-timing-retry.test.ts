import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

// A single slow CEL sample under load must not flip a gate: one immediate
// retry separates transient tail latency from genuinely slow expressions.
// Regression guard for flaky SOURCE_ACTION_NOT_EXPOSED turn failures.
function runtimeFor(script: Array<{ value: unknown; us: number }>) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  let calls = 0;
  const cel: any = {
    version: 'test-cel',
    evaluate: async () => { const s = script[Math.min(calls++, script.length - 1)]; return { celOutcome: 'TRUE', celValue: s.value, durationUs: s.us }; },
  };
  const provider: any = { provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null, call: async () => ({}) };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, cel, null as any, provider, { mode: 'local-live' } as any) as any;
  runtime.reset();
  return { runtime, calls: () => calls };
}
const session: any = { variables: {}, version: 1 };

test('one slow sample retries and still evaluates TRUE', async () => {
  const { runtime, calls } = runtimeFor([{ value: true, us: 9000 }, { value: true, us: 120 }]);
  const result = await runtime.eval('true', session);
  expect(result.celOutcome).toBe('TRUE');
  expect(calls()).toBe(2);
});

test('persistently slow CEL still fails closed to ERROR', async () => {
  const { runtime, calls } = runtimeFor([{ value: true, us: 9000 }, { value: true, us: 8000 }]);
  const result = await runtime.eval('true', session);
  expect(result.celOutcome).toBe('ERROR');
  expect(result.errorCode).toBe('CEL_EVALUATION_TIME_BUDGET');
  expect(calls()).toBe(2);
});

test('fast CEL never retries', async () => {
  const { runtime, calls } = runtimeFor([{ value: true, us: 120 }]);
  const result = await runtime.eval('true', session);
  expect(result.celOutcome).toBe('TRUE');
  expect(calls()).toBe(1);
});
