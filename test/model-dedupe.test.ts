import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

// Identical model-output failures on identical input repeat deterministically
// (observed: 5x MALFORMED_FUNCTION_CALL at temperature 0), so the second
// consecutive identical error throws instead of burning the retry sequence.
// Transport errors keep full retries; single blips are still absorbed.
function runtimeFor(script: Array<{ throw?: string } | { reply: string }>) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  let invocations = 0;
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async () => {
      const step = script[invocations] ?? script[script.length - 1];
      invocations++;
      if ('throw' in step && step.throw) throw new Error(step.throw);
      return { reply: 'reply' in step ? step.reply : 'hello' };
    },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  runtime.reset();
  return { runtime, invocations: () => invocations };
}

test('identical incomplete-generation errors stop after the second attempt', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_GENERATION_INCOMPLETE_MALFORMED_FUNCTION_CALL' }]);
  await expect(runtime.modelCall('synthesize', {}, 1, 0)).rejects.toThrow('GOOGLE_GENERATION_INCOMPLETE_MALFORMED_FUNCTION_CALL');
  expect(invocations()).toBe(2);
});

test('identical JSON errors stop after the second attempt', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'REASONING_JSON_INVALID' }]);
  await expect(runtime.modelCall('synthesize', {}, 1, 0)).rejects.toThrow('REASONING_JSON_INVALID');
  expect(invocations()).toBe(2);
});

test('a single model-output blip is still absorbed', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_GENERATION_INCOMPLETE_MALFORMED_FUNCTION_CALL' }, { reply: 'hi' }]);
  const result = await runtime.modelCall('synthesize', {}, 1, 0);
  expect(result).toEqual({ reply: 'hi' });
  expect(invocations()).toBe(2);
});

test('identical transport errors keep full retries', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_HTTP_429' }, { throw: 'GOOGLE_HTTP_429' }, { reply: 'hi' }]);
  const result = await runtime.modelCall('synthesize', {}, 1, 0);
  expect(result).toEqual({ reply: 'hi' });
  expect(invocations()).toBe(3);
}, 20000);

test('differing errors do not trigger the dedupe', async () => {
  const { runtime, invocations } = runtimeFor([{ throw: 'GOOGLE_GENERATION_INCOMPLETE_MALFORMED_FUNCTION_CALL' }, { throw: 'GOOGLE_HTTP_429' }, { reply: 'hi' }]);
  const result = await runtime.modelCall('synthesize', {}, 1, 0);
  expect(result).toEqual({ reply: 'hi' });
  expect(invocations()).toBe(3);
}, 20000);
