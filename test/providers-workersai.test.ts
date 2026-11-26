import { expect, test } from 'bun:test';
import { WORKERS_AI_GEMMA_4_MODEL, WORKERS_AI_MODEL, WorkersAiProvider, liveProvider } from '../cli/providers.ts';

const aiFor = (run: (model: string, body: any) => Promise<any>) => ({ run });

test('workers-ai uses the live-validated default pin', () => {
  const provider = new WorkersAiProvider(aiFor(async () => ({})) as any);
  expect(provider.model).toBe('@cf/mistralai/mistral-small-3.1-24b-instruct');
  expect(provider.model).toBe(WORKERS_AI_MODEL);
  expect(provider.model).not.toBe('@cf/nvidia/nemotron-3-120b-a12b');
});

test('workers-ai accepts gemma 4 and rejects unknown models', () => {
  const ai = aiFor(async () => ({}));
  const provider = new WorkersAiProvider(ai as any, WORKERS_AI_GEMMA_4_MODEL);
  expect(provider.model).toBe('@cf/google/gemma-4-26b-a4b-it');
  expect(() => new WorkersAiProvider(ai as any, '@cf/unknown/model')).toThrow('WORKERS_AI_MODEL_REJECTED');
});

test('workers-ai calls fail loud (disabled account-wide)', async () => {
  const ai = aiFor(async () => { throw new Error('WORKERS_AI_MUST_NOT_BE_CALLED'); });
  const provider = new WorkersAiProvider(ai as any, WORKERS_AI_GEMMA_4_MODEL);
  await expect(provider.call('infer', { text: 'hi' })).rejects.toThrow('WORKERS_AI_DISABLED');
});

test('liveProvider honors policy model for workers-ai', () => {
  const gemma = liveProvider({ provider: { kind: 'workers-ai', model: WORKERS_AI_GEMMA_4_MODEL } }, { AI: aiFor(async () => ({})) as any }) as WorkersAiProvider;
  expect(gemma).toBeInstanceOf(WorkersAiProvider);
  expect(gemma.model).toBe(WORKERS_AI_GEMMA_4_MODEL);
  const def = liveProvider({ provider: { kind: 'workers-ai' } }, { AI: aiFor(async () => ({})) as any }) as WorkersAiProvider;
  expect(def.model).toBe(WORKERS_AI_MODEL);
});
