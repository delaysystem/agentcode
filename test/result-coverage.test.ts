import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

// Real Runtime.coversResults: a reply that adds nothing beyond one call's
// output while other calls returned must be rejected for repair.
function runtime() {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  const provider: any = { provider: 'synthetic-test', model: 'test-model', call: async () => { throw new Error('UNUSED'); } };
  return new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
}
const john = { action: 'StudentLookupAction', arguments: { searchQuery: 'john' }, outputs: { resultsFound: true, resultSummary: 'Found 3 students matching "john": Sarah Johnson, john porm.' } };
const louie = { action: 'StudentLookupAction', arguments: { searchQuery: 'louie' }, outputs: { resultsFound: true, resultSummary: 'Louie lookup returned: louie smith (Director).' } };

test('coversResults rejects a verbatim echo of one result while others exist', () => {
  const r = runtime();
  expect(r.coversResults('Found 3 students matching "john": Sarah Johnson, john porm.', [john, louie])).toBe(false);
  expect(r.coversResults('Louie lookup returned: louie smith (Director).', [john, louie])).toBe(false);
});

test('coversResults accepts combined, short, and single-result replies', () => {
  const r = runtime();
  expect(r.coversResults('John search: Sarah Johnson, john porm. Louie search: louie smith (Director).', [john, louie])).toBe(true);
  expect(r.coversResults('Done.', [john, louie])).toBe(true);
  expect(r.coversResults('Found 3 students matching "john": Sarah Johnson, john porm.', [john])).toBe(true);
  expect(r.coversResults('', [john, louie])).toBe(true);
  expect(r.coversResults('Anything.', [{ action: 'x' }, { outputs: null }])).toBe(true);
});

test('synthesis rejects a single-result echo and retries with a coverage repair', async () => {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {}, policy: { simulationOnly: true, executionMode: 'local-live' } };
  const seen: any[] = [];
  const provider: any = {
    provider: 'synthetic-test', model: 'test-model', lastUsage: null, lastExchange: null,
    call: async (_op: string, input: any) => {
      seen.push(input);
      return seen.length === 1 ? { reply: 'Found 3 students matching "john": Sarah Johnson, john porm.' } : { reply: 'John: Sarah Johnson, john porm. Louie: louie smith.' };
    },
  };
  const r = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  r.reset();
  const { assert } = await import('../cli/common.ts');
  const reply = await r.synthesis({}, { turn: 1 } as any, 0, async (value: any) => { assert(r.coversResults(value.reply, [john, louie]), 'RESULT_COVERAGE_INCOMPLETE'); });
  expect(reply).toEqual({ reply: 'John: Sarah Johnson, john porm. Louie: louie smith.' });
  expect(r.modelRecords.map((m: any) => m.validation)).toEqual(['REJECTED', 'ACCEPTED']);
  expect(r.modelRecords[0].rejectionCode).toBe('RESULT_COVERAGE_INCOMPLETE');
  expect(seen[1].semanticRepair).toContain('omitted prior call findings');
});
