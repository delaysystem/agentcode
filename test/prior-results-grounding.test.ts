import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

function runtimeFor() {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: {
      simulationOnly: true, synthetic: true, executionMode: 'local-live',
      variables: { contact_id: { tier: 0 } },
      actions: {
        Issue_Resort_Credit: { class: 'A', target: 'flow://x' },
        QueryRecords: { class: 'C', target: 'flow://y' },
        GetRecordDetails: { class: 'C', target: 'standard://x', inputs: { recordId: { required: true } }, outputs: {} },
      },
    },
  };
  const provider: any = { provider: 'scripted', model: 'test-model', lastUsage: null, lastExchange: null, call: async () => ({}) };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any);
  (runtime as any).reset();
  return runtime as any;
}

function withTrace(trace: any[]) {
  const rt = runtimeFor();
  rt.activeState = { variables: { contact_id: '003ZZZ' }, trace, timeZone: 'UTC', working: null };
  return rt;
}

const successTurn = (action: string, outputs: any) => ({
  status: 'COMPLETE',
  phases: {
    phase5_execution_synthesis: {
      toolRounds: [{ round: 1, selectedAction: action, invocation: { function: 'flow://x', result: { status: 'SUCCESS', outputs } } }],
    },
  },
});

test('priorResults collects SUCCESS toolRounds across phases, skips failures', () => {
  const rt = withTrace([
    successTurn('Issue_Resort_Credit', { amount: 37, id: 'a06x' }),
    { status: 'FAILED', phases: { other_phase: { toolRounds: [{ selectedAction: 'QueryRecords', invocation: { result: { status: 'ERROR', outputs: {} } } }] } } },
  ]);
  const prior = rt.priorResults();
  expect(prior.length).toBe(1);
  expect(prior[0].action).toBe('Issue_Resort_Credit');
  expect(prior[0].actionClass).toBe('A');
  expect(prior[0].outputs).toEqual({ amount: 37, id: 'a06x' });
});

test('priorResults bounds to the last four turns and compacts outputs', () => {
  const turns = Array.from({ length: 6 }, (_, i) =>
    successTurn('QueryRecords', { n: i, big: 'x'.repeat(500), list: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }));
  const rt = withTrace(turns);
  const prior = rt.priorResults();
  expect(prior.length).toBe(4);
  expect(prior[0].outputs.n).toBe(2);
  expect(prior[0].outputs.big.length).toBe(200);
  expect(prior[0].outputs.list.length).toBe(8);
});

test('grounded allows follow-up completion verbs evidenced by prior SUCCESS', () => {
  const rt = withTrace([successTurn('Issue_Resort_Credit', { amount: 37 })]);
  expect(rt.grounded('Yes, the $37 resort credit was issued.', {}, [])).toBe(true);
});

test('grounded still rejects ungrounded follow-ups with no prior evidence', () => {
  const rt = withTrace([]);
  expect(rt.grounded('Yes, the $37 resort credit was issued.', {}, [])).toBe(false);
  expect(rt.grounded('You were refunded.', {}, [])).toBe(false);
});

test('grounded licenses refund verbs only on class-A evidence, current or prior', () => {
  const rtQuery = withTrace([successTurn('QueryRecords', { count: 1 })]);
  expect(rtQuery.grounded('You were refunded.', {}, [])).toBe(false);
  const rtIssue = withTrace([successTurn('Issue_Resort_Credit', { amount: 37 })]);
  expect(rtIssue.grounded('You were refunded.', {}, [])).toBe(true);
  const rtEmpty = withTrace([]);
  expect(rtEmpty.grounded('You were refunded.', {}, [{ actionClass: 'A' }])).toBe(true);
});

test('grounded keeps the tier-0 rule absolute even with prior evidence', () => {
  const rt = withTrace([successTurn('Issue_Resort_Credit', { contact: '003ZZZ' })]);
  expect(rt.grounded('Done for 003ZZZ.', {}, [])).toBe(false);
});

const successTurnWithArgs = (action: string, args: any, outputs: any) => ({
  status: 'COMPLETE',
  phases: {
    phase5_execution_synthesis: {
      toolRounds: [{ round: 1, selectedAction: action, arguments: args, invocation: { function: 'flow://x', result: { status: 'SUCCESS', outputs } } }],
    },
  },
});

test('priorResults carries success-round arguments alongside outputs', () => {
  const rt = withTrace([successTurnWithArgs('Issue_Resort_Credit', { amount: 37 }, { creditId: 'a06x' })]);
  const prior = rt.priorResults();
  expect(prior.length).toBe(1);
  expect(prior[0].args).toEqual({ amount: 37 });
  expect(prior[0].outputs).toEqual({ creditId: 'a06x' });
});

test('grounded allows amounts evidenced only by prior success arguments', () => {
  // Live shape: the Issue flow returns only the created record id; the
  // amount the turn acted upon lives in the success-round arguments.
  const rt = withTrace([successTurnWithArgs('Issue_Resort_Credit', { amount: 37, membership: 'E2E1' }, { creditId: 'a06x' })]);
  expect(rt.grounded('Yes, the $37 resort credit is on the record.', {}, [])).toBe(true);
});

const readbackAction = () => ({
  id: 'GetRecordDetails',
  inputs: { recordId: { 'lightning:type': 'lightning__recordIdType' } },
  bindings: { recordId: { model: true } },
});
const confirmSession = (utterance: string) => ({
  variables: {}, history: [],
  working: { turn: { clientInput: utterance, phases: {} } },
  timeZone: 'UTC',
});
const CONFIRM = 'Can you confirm the $37 resort credit for membership 10002777 is on the record?';

test('validateArguments grounds recordId from prior SUCCESS outputs', async () => {
  // Live 06-confirm shape: the read-back id was verified by the prior
  // turn's Issue SUCCESS; the confirm utterance itself carries no id.
  const rt = withTrace([successTurn('Issue_Resort_Credit', { creditId: 'a1QgK000003vQorUAE' })]);
  await rt.validateArguments(readbackAction(), confirmSession(CONFIRM), { recordId: 'a1QgK000003vQorUAE' });
});

test('validateArguments still rejects invented recordId with no prior evidence', async () => {
  const rt = withTrace([]);
  await expect(rt.validateArguments(readbackAction(), confirmSession(CONFIRM), { recordId: 'a1QgK000003vQorUAE' }))
    .rejects.toThrow('ACTION_ARGUMENT_UNGROUNDED:recordId');
});

test('validateArguments ignores prior FAILED outputs', async () => {
  const rt = withTrace([{
    status: 'COMPLETE',
    phases: { phase5_execution_synthesis: { toolRounds: [{ round: 1, selectedAction: 'Issue_Resort_Credit', invocation: { function: 'flow://x', result: { status: 'ERROR', outputs: { creditId: 'a1QgK000003vQorUAE' } } } }] } },
  }]);
  await expect(rt.validateArguments(readbackAction(), confirmSession(CONFIRM), { recordId: 'a1QgK000003vQorUAE' }))
    .rejects.toThrow('ACTION_ARGUMENT_UNGROUNDED:recordId');
});
