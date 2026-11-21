import { expect, test } from 'bun:test';
import { Runtime, fuseMatchesContext } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

const fusedBase = () => ({
  assessment: { needsAction: false },
  reply: 'Hi!',
  utterance: 'hello',
  history: [],
  facts: {},
  instructions: ['Be nice.'],
});
const synthInput = () => ({
  utterance: 'hello',
  history: [],
  facts: {},
  instructions: ['Be nice.'],
  results: [],
  tools: [{ id: 'check_weather' }],
});

test('fuseMatchesContext accepts identical contexts', () => {
  expect(fuseMatchesContext(synthInput(), [], fusedBase())).toBe(true);
});

test('fuseMatchesContext rejects every divergence dimension', () => {
  const good = synthInput();
  const fused = fusedBase();
  expect(fuseMatchesContext(good, [], { ...fused, assessment: { needsAction: true } })).toBe(false);
  expect(fuseMatchesContext({ ...good, utterance: 'bye' }, [], fused)).toBe(false);
  expect(fuseMatchesContext({ ...good, results: [{ action: 'x' }] }, [], fused)).toBe(false);
  expect(fuseMatchesContext(good, [{ value: 'v', fallback: 'repair', visibility: 'natural' }], fused)).toBe(false);
  expect(fuseMatchesContext({ ...good, history: [{ user: 'hi' }] }, [], fused)).toBe(false);
  expect(fuseMatchesContext({ ...good, facts: { a: 1 } }, [], fused)).toBe(false);
  expect(fuseMatchesContext({ ...good, instructions: ['Other.'] }, [], fused)).toBe(false);
  expect(fuseMatchesContext(good, [], undefined as any)).toBe(false);
  expect(fuseMatchesContext(good, [], { ...fused, assessment: {} as any })).toBe(false);
});

function scriptedProvider(value: any) {
  let calls = 0;
  const seen: any[] = [];
  return {
    provider: 'scripted-fuse-probe', model: 'test-model', lastUsage: null, lastExchange: null,
    calls: () => calls, seen,
    call: async (operation: string, input: any) => { calls++; seen.push({ operation, input }); return structuredClone(value); },
  };
}
function runtimeFor(provider: any) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', variables: {} } };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any);
  (runtime as any).reset();
  return runtime as any;
}
const inferValue = { topicCandidates: [{ topicId: 't', selfScore: 0.9 }], slotOps: [], flags: { needsClarification: false, language: 'en' } };
const fusedValue = { inference: inferValue, assessment: { needsAction: false }, reply: 'Hi!' };

test('modelCall validates fused responses against the fused schema', async () => {
  const provider = scriptedProvider(fusedValue);
  const value = await runtimeFor(provider).modelCall('fuse', {}, 1, 0);
  expect(value).toEqual(fusedValue);
  expect(provider.calls()).toBe(1);
});

test('malformed fused responses fail fast on repeat like other ops', async () => {
  const provider = scriptedProvider({ inference: inferValue, assessment: { needsAction: 'yes' }, reply: 'Hi!' });
  await expect(runtimeFor(provider).modelCall('fuse', {}, 1, 0)).rejects.toThrow('REASONING_SCHEMA_INVALID');
  expect(provider.calls()).toBe(2);
});

function fuseSession(fused: any, on = true) {
  return { working: { fused }, integrations: { fuseInference: on }, variables: {}, provenance: {} } as any;
}

test('matching fused reply substitutes without a provider call', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const session = fuseSession(fusedBase());
  const out = await runtime.synthesisWithVerbatim(synthInput(), session, 0, [], async () => {});
  expect(out).toEqual({ reply: 'Hi!' });
  expect(provider.calls()).toBe(0);
  expect(session.working.fused).toBeUndefined();
});

test('action-needed assessment falls back to the legacy call', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const out = await runtime.synthesisWithVerbatim(synthInput(), fuseSession({ ...fusedBase(), assessment: { needsAction: true } }), 0, [], async () => {});
  expect(out).toEqual({ reply: 'legacy reply' });
  expect(provider.calls()).toBe(1);
  expect(provider.seen[0].operation).toBe('synthesize');
});

test('fuse accepts phase-5 fragments that extend the fused instruction prefix', () => {
  const fused = { ...fusedBase(), instructions: ['Be nice.'] };
  const input = { ...synthInput(), instructions: ['Be nice.', 'dynamic: Alice'] };
  expect(fuseMatchesContext(input, [], fused)).toBe(true);
});

test('fuse rejects a different instruction prefix', () => {
  const fused = { ...fusedBase(), instructions: ['Be nice.'] };
  const input = { ...synthInput(), instructions: ['Be evil.', 'dynamic: Alice'] };
  expect(fuseMatchesContext(input, [], fused)).toBe(false);
});

test('context mismatch falls back to the legacy call', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const out = await runtime.synthesisWithVerbatim({ ...synthInput(), facts: { a: 1 } }, fuseSession(fusedBase()), 0, [], async () => {});
  expect(out).toEqual({ reply: 'legacy reply' });
  expect(provider.calls()).toBe(1);
});

test('fused reply failing validation falls back to the legacy call', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const validate = async (r: any) => { if (r.reply === 'Hi!') throw new Error('UNGROUNDED_REPLY'); };
  const out = await runtime.synthesisWithVerbatim(synthInput(), fuseSession(fusedBase()), 0, [], validate);
  expect(out).toEqual({ reply: 'legacy reply' });
  expect(provider.calls()).toBe(1);
});

test('toggle off ignores the fused draft and runs legacy', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const out = await runtime.synthesisWithVerbatim(synthInput(), fuseSession(fusedBase(), false), 0, [], async () => {});
  expect(out).toEqual({ reply: 'legacy reply' });
  expect(provider.calls()).toBe(1);
});

test('non-empty results or requirements fall back to the legacy call', async () => {
  const provider = scriptedProvider({ reply: 'legacy reply' });
  const runtime = runtimeFor(provider);
  const withResults = await runtime.synthesisWithVerbatim({ ...synthInput(), results: [{ action: 'x', status: 'SUCCESS', outputs: {} }] }, fuseSession(fusedBase()), 0, [], async () => {});
  expect(withResults).toEqual({ reply: 'legacy reply' });
  const withReqs = await runtime.synthesisWithVerbatim(synthInput(), fuseSession(fusedBase()), 0, [{ value: 'must-appear', fallback: 'append', visibility: 'natural' }], async () => {});
  expect((withReqs as any).reply).toContain('must-appear');
  expect(provider.calls()).toBe(3);
});
