import { expect, test } from 'bun:test';
import { autosplitMergedArgs, composeEchoReply, fanoutArguments, fanoutItems, fanoutRemaining, resolveRouterBypass, splitListValue } from '../cli/call-saving.ts';

const routerTools = [{ kind: 'transition', target: 'learning' }, { kind: 'transition', target: 'off_topic' }];
const subagents = [{ id: 'agent_router', topics: ['agent_router'] }, { id: 'learning', topics: ['learning'] }, { id: 'off_topic', topics: ['off_topic'] }];

test('pure router with a clear top topic bypasses to its owner', () => {
  expect(resolveRouterBypass({ tools: routerTools, subagents, candidates: [{ topicId: 'learning', selfScore: 0.95 }, { topicId: 'off_topic', selfScore: 0.1 }] })).toBe('learning');
});

test('bypass fails closed: mixed tools, ties, weak or unmapped topics', () => {
  const candidates = [{ topicId: 'learning', selfScore: 0.95 }];
  expect(resolveRouterBypass({ tools: [...routerTools, { kind: 'action' }], subagents, candidates })).toBe(null);
  expect(resolveRouterBypass({ tools: routerTools, subagents, candidates: [{ topicId: 'learning', selfScore: 0.4 }] })).toBe(null);
  expect(resolveRouterBypass({ tools: routerTools, subagents, candidates: [{ topicId: 'learning', selfScore: 0.8 }, { topicId: 'off_topic', selfScore: 0.8 }] })).toBe(null);
  expect(resolveRouterBypass({ tools: routerTools, subagents, candidates: [{ topicId: 'unknown', selfScore: 0.9 }] })).toBe(null);
  expect(resolveRouterBypass({ tools: routerTools, subagents, candidates: undefined })).toBe(null);
  expect(resolveRouterBypass({ tools: [], subagents, candidates })).toBe(null);
});

test('bypass needs exactly one tool to the mapped subagent', () => {
  const candidates = [{ topicId: 'learning', selfScore: 0.9 }];
  expect(resolveRouterBypass({ tools: [{ kind: 'transition', target: 'off_topic' }], subagents, candidates })).toBe(null);
  expect(resolveRouterBypass({ tools: [...routerTools, { kind: 'transition', target: 'learning' }], subagents, candidates })).toBe(null);
});

const stringInputs = { searchQuery: { required: true } };

test('fan-out accepts same-length string arrays on plain inputs', () => {
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: ['john', 'louie'] } })).toEqual([{ name: 'searchQuery', items: ['john', 'louie'] }]);
  expect(fanoutArguments({ searchQuery: ['john', 'louie'], other: 1 }, [{ name: 'searchQuery', items: ['john', 'louie'] }], 1)).toEqual({ searchQuery: 'louie', other: 1 });
});

test('fan-out fails closed on shape violations', () => {
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: 'john' } })).toBe(null);
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: [] } })).toBe(null);
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: ['john', 3] } })).toBe(null);
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: ['john', ''] } })).toBe(null);
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'] } })).toBe(null);
  expect(fanoutItems({ inputs: stringInputs, args: { searchQuery: ['john'], other: ['x', 'y'] } })).toBe(null);
  expect(fanoutItems({ inputs: {}, args: { searchQuery: ['john'] } })).toBe(null);
  expect(fanoutItems({ inputs: { searchQuery: { 'lightning:type': 'lightning__dateType' } } as any, args: { searchQuery: ['john'] } })).toBe(null);
  expect(fanoutItems({ inputs: { searchQuery: { type: 'number' } }, args: { searchQuery: ['john'] } })).toBe(null);
});

test('echo composes only when every result carries summary text', () => {
  const results = [{ outputs: { resultSummary: 'aaa', resultsFound: true } }, { outputs: { resultSummary: 'bbb' } }];
  expect(composeEchoReply(results)).toBe('aaa\n\nbbb');
  expect(composeEchoReply([])).toBe(null);
  expect(composeEchoReply([{ outputs: { resultSummary: 'aaa' } }, { outputs: {} }])).toBe(null);
  expect(composeEchoReply([{ outputs: { resultSummary: '  ' } }])).toBe(null);
  expect(composeEchoReply([{ outputs: { reply: 'delegated' } }])).toBe(null);
});

test('autosplit rewrites merged strings into arrays for plain string inputs', () => {
  const inputs = { searchQuery: { type: 'string' } };
  expect(autosplitMergedArgs(inputs, { searchQuery: 'john and louie' })).toEqual({ searchQuery: ['john', 'louie'] });
  expect(autosplitMergedArgs(inputs, { searchQuery: 'amy, bob and cat' })).toEqual({ searchQuery: ['amy', 'bob', 'cat'] });
  expect(autosplitMergedArgs(inputs, { searchQuery: 'john' })).toBe(null);
  expect(autosplitMergedArgs(inputs, { searchQuery: 'Hi John and Louie, welcome' })).toBe(null);
});

test('autosplit fails closed on nested merges, typed inputs and ragged splits', () => {
  const inputs = { searchQuery: { type: 'string' } };
  expect(autosplitMergedArgs(inputs, { searchQuery: 'john and louie', filter: { q: 'a and b' } })).toBe(null);
  expect(autosplitMergedArgs(inputs, { filter: { q: 'a and b' } })).toBe(null);
  expect(autosplitMergedArgs({ searchQuery: { type: 'number' } }, { searchQuery: 'john and louie' })).toBe(null);
  expect(autosplitMergedArgs({ searchQuery: { 'lightning:type': 'x' } } as any, { searchQuery: 'john and louie' })).toBe(null);
  expect(autosplitMergedArgs({ a: { type: 'string' }, b: { type: 'string' } }, { a: 'x and y', b: 'p, q and r' })).toBe(null);
  expect(splitListValue('R&D')).toBe(null);
});

test('fanout remaining tracks this-pass SUCCESS results for the action', () => {
  const specs = [{ name: 'searchQuery', items: ['john', 'louie'] }];
  expect(fanoutRemaining(specs, [], 'StudentLookupAction')).toEqual([0, 1]);
  const john = { action: 'StudentLookupAction', status: 'SUCCESS', arguments: { searchQuery: 'john' }, outputs: {} };
  expect(fanoutRemaining(specs, [john], 'StudentLookupAction')).toEqual([1]);
  expect(fanoutRemaining(specs, [john, { action: 'StudentLookupAction', status: 'SUCCESS', arguments: { searchQuery: 'louie' }, outputs: {} }], 'StudentLookupAction')).toEqual([]);
  expect(fanoutRemaining(specs, [{ action: 'OtherAction', status: 'SUCCESS', arguments: { searchQuery: 'john' }, outputs: {} }], 'StudentLookupAction')).toEqual([0, 1]);
  expect(fanoutRemaining(specs, [{ action: 'StudentLookupAction', status: 'FAILURE', arguments: { searchQuery: 'john' }, outputs: {} }], 'StudentLookupAction')).toEqual([0, 1]);
});
