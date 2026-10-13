import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';
import { assert } from '../cli/common.ts';

// Real Runtime merge detection: "john and louie" in one argument must split
// into sequential calls, while prose, codes, and numeric lists pass through.
// A repeated identical call after rejection insists the term is indivisible.
function runtimeWith(script: any[]) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  const seen: any[] = [];
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async (_op: string, input: any) => { seen.push(input); return script[Math.min(seen.length, script.length) - 1]; },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  runtime.reset();
  return { runtime, seen };
}
const merged = (args: any) => ({ action: 'search_students', arguments: args });

test('splitConjoined flags entity lists, spares prose codes and numbers', () => {
  const { runtime: r } = runtimeWith([]);
  expect(r.splitConjoined('john and louie')).toEqual(['john', 'louie']);
  expect(r.splitConjoined('john or louie')).toEqual(['john', 'louie']);
  expect(r.splitConjoined('amy, bob and cat')).toEqual(['amy', 'bob', 'cat']);
  expect(r.splitConjoined('john & louie')).toEqual(['john', 'louie']);
  expect(r.splitConjoined('john')).toBeNull();
  expect(r.splitConjoined('Hi John and Louie, welcome')).toBeNull();
  expect(r.splitConjoined('New York and Boston')).toBeNull();
  expect(r.splitConjoined('R&D')).toBeNull();
  expect(r.splitConjoined('AT&T')).toBeNull();
  expect(r.splitConjoined('1,000')).toBeNull();
  expect(r.splitConjoined('flavor')).toBeNull();
  expect(r.hasMergedArguments({ searchQuery: 'john and louie' })).toBe(true);
  expect(r.hasMergedArguments({ searchQuery: 'john' })).toBe(false);
  expect(r.hasMergedArguments({ nested: { q: 'a or b' } })).toBe(true);
});

test('synthesis rejects a merged call and accepts the split retry', async () => {
  const { runtime: r, seen } = runtimeWith([merged({ searchQuery: 'john and louie' }), merged({ searchQuery: 'john' })]);
  const validate = async (value: any) => { assert(!r.hasMergedArguments(value.arguments) || r.mergedOverride(value), 'MERGED_ACTION_ARGUMENTS'); };
  const result = await r.synthesis({}, { turn: 1, working: { turn: { callSaving: false } } } as any, 0, validate);
  expect(result).toEqual(merged({ searchQuery: 'john' }));
  expect(r.modelRecords.map((m: any) => m.validation)).toEqual(['REJECTED', 'ACCEPTED']);
  expect(r.modelRecords[0].rejectionCode).toBe('MERGED_ACTION_ARGUMENTS');
  expect(seen[1].semanticRepair).toContain('only the first item');
});

test('synthesis guides a merged call toward an array when call saving is on', async () => {
  const { runtime: r, seen } = runtimeWith([merged({ searchQuery: 'john and louie' }), merged({ searchQuery: ['john', 'louie'] })]);
  const validate = async (value: any) => { assert(!r.hasMergedArguments(value.arguments) || r.mergedOverride(value), 'MERGED_ACTION_ARGUMENTS'); };
  const result = await r.synthesis({}, { turn: 1 } as any, 0, validate);
  expect(result).toEqual(merged({ searchQuery: ['john', 'louie'] }));
  expect(r.modelRecords.map((m: any) => m.validation)).toEqual(['REJECTED', 'ACCEPTED']);
  expect(seen[1].semanticRepair).toContain('an array of the separate items');
});

test('synthesis accepts an identical repeat as an indivisible term', async () => {
  const call = merged({ searchQuery: 'fish and chips' });
  const { runtime: r } = runtimeWith([call, structuredClone(call)]);
  const validate = async (value: any) => { assert(!r.hasMergedArguments(value.arguments) || r.mergedOverride(value), 'MERGED_ACTION_ARGUMENTS'); };
  const result = await r.synthesis({}, { turn: 1 } as any, 0, validate);
  expect(result).toEqual(call);
  expect(r.modelRecords.map((m: any) => m.validation)).toEqual(['REJECTED', 'ACCEPTED']);
});
