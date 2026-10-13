import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

// Real Runtime accounting: transient provider blips inside one logical call's
// bounded retry sequence must not consume the turn budget. Regression guard
// for greetings failing with MODEL_BUDGET_EXHAUSTED on small agents. The
// default limit is 8: a router flow with two actions and a reply needs 5
// logical calls, leaving headroom for 3 semantic-repair rounds.
function runtimeFor(script: Array<{ throw?: string } | { reply: string }>) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  let invocations = 0;
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async () => {
      const step = script[invocations] ?? { reply: 'hello' };
      invocations++;
      if ('throw' in step && step.throw) throw new Error(step.throw);
      return { reply: 'reply' in step ? step.reply : 'hello' };
    },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  runtime.reset();
  return { runtime, invocations: () => invocations };
}

test('retry attempts do not consume the logical turn budget', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_RESPONSE_MISSING' }, { throw: 'GOOGLE_RESPONSE_MISSING' }, { reply: 'hi' }]);
  expect(runtime.modelLimit).toBe(8);
  const result = await runtime.modelCall('synthesize', {}, 1, 0);
  expect(result).toEqual({ reply: 'hi' });
  expect(invocations()).toBe(3);
  expect(runtime.calls).toBe(1);
  expect(runtime.modelRecords.length).toBe(3);
  expect(runtime.modelRecords.map((r: any) => r.status)).toEqual(['FAILURE', 'FAILURE', 'SUCCESS']);
});

test('budget gates the ninth logical call, never a retry', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_TIMEOUT' }, { reply: 'hi' }]);
  await runtime.modelCall('synthesize', {}, 1, 0);
  for (let i = 0; i < 7; i++) await runtime.modelCall('synthesize', {}, 1, 0);
  expect(runtime.calls).toBe(8);
  expect(invocations()).toBe(9);
  await expect(runtime.modelCall('synthesize', {}, 1, 0)).rejects.toThrow('MODEL_BUDGET_EXHAUSTED');
  expect(invocations()).toBe(9);
});
