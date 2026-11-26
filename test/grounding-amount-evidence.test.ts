import { expect, test } from 'bun:test';
import { Runtime, snapshotAmountEvidence } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

const SNAPSHOT = [
  'Object: Credit__c (C-00000327)',
  'Id: a1QgK0000047QGPUA2',
  'OwnerId: 005gK000099uqXBQAY',
  'Name: C-00000327',
  'CreatedDate: 2026-11-26T17:41:52.000+0000',
  'Amount__c: 37',
  'Contact__c: 003gK000019xuzoQAA',
].join('\n');

test('pure: Amount__c snapshot lines ground $ claims', () => {
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 37)).toBe(true);
  expect(snapshotAmountEvidence([{ snapshot: SNAPSHOT }], 37)).toBe(true);
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 38)).toBe(false);
  expect(snapshotAmountEvidence('Amount__c: 37', 37)).toBe(true);
  expect(snapshotAmountEvidence('amount: 37', 37)).toBe(true);
  expect(snapshotAmountEvidence('AMOUNT: 37', 37)).toBe(true);
  expect(snapshotAmountEvidence('Total__c: 100', 100)).toBe(true);
  expect(snapshotAmountEvidence('Amount__c: 37.50', 37.5)).toBe(true);
});

test('pure: IDs, dates, counts, and malformed lines never ground $ claims', () => {
  // Record-ID digit runs (0047 inside the id) must not ground $47.
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 47)).toBe(false);
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 7)).toBe(false);
  // Date fragments must not ground.
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 26)).toBe(false);
  expect(snapshotAmountEvidence({ snapshot: SNAPSHOT }, 2026)).toBe(false);
  // Non-amount fields must not ground, even with exact-name prefixes.
  expect(snapshotAmountEvidence('Quantity: 5', 5)).toBe(false);
  expect(snapshotAmountEvidence('TotalRecords: 3', 3)).toBe(false);
  expect(snapshotAmountEvidence('total_count: 7', 7)).toBe(false);
  // Malformed lines fail closed (no evidence, no crash).
  expect(snapshotAmountEvidence('Amount__c: 37 USD', 37)).toBe(false);
  expect(snapshotAmountEvidence('Amount__c: thirty-seven', 37)).toBe(false);
  expect(snapshotAmountEvidence('Amount__c:', 37)).toBe(false);
  expect(snapshotAmountEvidence(': 37', 37)).toBe(false);
  expect(snapshotAmountEvidence('no fields here', 37)).toBe(false);
  expect(snapshotAmountEvidence(null, 37)).toBe(false);
  expect(snapshotAmountEvidence(37, 37)).toBe(false);
  expect(snapshotAmountEvidence(undefined, 37)).toBe(false);
});

function runtimeFor() {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: { planner: {}, topics: [] }, policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', variables: {}, actions: {} } };
  return new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any,
    { provider: 'google', model: 'test-model', call: async () => { throw new Error('UNUSED'); } } as any, { mode: 'local-live', seed: 'amount-evidence-test' } as any) as any;
}

test('grounded: tool-returned amounts in prose snapshots ground $ replies (no prior turn)', () => {
  const rt = runtimeFor();
  const results = [{ action: 'GetRecordDetails', status: 'SUCCESS', outputs: { snapshot: SNAPSHOT } }];
  expect(rt.grounded('Yes, I can confirm that the $37 resort credit (record name C-00000327) is on the record.', {}, results)).toBe(true);
});

test('grounded: invented amounts still fail without tool evidence', () => {
  const rt = runtimeFor();
  const results = [{ action: 'GetRecordDetails', status: 'SUCCESS', outputs: { snapshot: SNAPSHOT } }];
  expect(rt.grounded('Yes, I can confirm that the $38 resort credit is on the record.', {}, results)).toBe(false);
  // Utterance echo alone never grounds: no results, no prior, amount only in user text.
  expect(rt.grounded('Confirmed your $1000000 credit.', {}, [])).toBe(false);
});
