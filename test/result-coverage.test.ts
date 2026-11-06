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

// Positive evidence rule: a success-claim reply must cite at least one
// output/argument value. Observed live: "I found the contact record
// associated with the membership number you provided." named nothing.
const contactResult = {
  action: 'QueryRecords', status: 'SUCCESS',
  arguments: { membershipNumber: 'MEM-1001' },
  outputs: { Id: '003g500000RnDPcAAN', Name: 'Rose Gonzalez', Email: 'rose@edge.com', Phone: '(512) 757-6000' },
};
const issueResult = {
  action: 'Issue_Resort_Credit', status: 'SUCCESS',
  arguments: { amount: 37, contactId: '003g500000RnDPcAAN' },
  outputs: { Id: 'a05g500000Dg3QDAAZ' },
};

test('coversResults rejects a proof-less success claim, accepts cited ones', () => {
  const r = runtime();
  expect(r.coversResults('I found the contact record associated with the membership number you provided.', [contactResult])).toBe(false);
  expect(r.coversResults('I found Rose Gonzalez (MEM-1001).', [contactResult])).toBe(true);
  expect(r.coversResults('I found the contact: rose@edge.com, (512) 757-6000.', [contactResult])).toBe(true);
  expect(r.coversResults('The resort credit of $37 has been successfully issued.', [issueResult])).toBe(true);
  expect(r.coversResults('Created credit C-00000087 for Rose Gonzalez.', [{ action: 'x', status: 'SUCCESS', arguments: {}, outputs: { Name: 'C-00000087' } }])).toBe(true);
});

test('coversResults rejects invented citations and passes non-claims', () => {
  const r = runtime();
  expect(r.coversResults('I found MEM-9999.', [contactResult])).toBe(false);
  expect(r.coversResults('No records found for MEM-1001.', [contactResult])).toBe(true);
  expect(r.coversResults('Done.', [contactResult])).toBe(true);
  expect(r.coversResults('I found the record.', [{ action: 'x', status: 'FAILED', outputs: {} }])).toBe(true);
  expect(r.coversResults('I found the record.', [{ verbatimMergeRequirements: [] }])).toBe(true);
});

function groundedRuntime() {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', variables: {}, actions: {} },
  };
  const provider: any = { provider: 'synthetic-test', model: 'test-model', call: async () => { throw new Error('UNUSED'); } };
  const r = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any, provider, { mode: 'local-live' } as any) as any;
  r.reset();
  r.activeState = { variables: {}, trace: [], timeZone: 'UTC', working: null };
  return r;
}

test('grounded verb gate covers lookup verbs and requires success results', () => {
  const r = groundedRuntime();
  expect(r.grounded('I found the contact record.', {}, [])).toBe(false);
  expect(r.grounded('I have successfully summarized the record.', {}, [])).toBe(false);
  expect(r.grounded('I found Rose Gonzalez.', {}, [contactResult])).toBe(true);
  expect(r.grounded('No records found.', {}, [])).toBe(true);
  expect(r.grounded('Done.', {}, [])).toBe(true);
});

test('labelsMatch verifies label:value pairs against evidence', () => {
  const r = runtime();
  expect(r.labelsMatch('Issued to Rose Gonzalez (membership number MEM-1001, credit ID a05g500000Dg3QDAAZ).', [contactResult, issueResult])).toBe(true);
  expect(r.labelsMatch('Found Rose Gonzalez, email rose@edge.com, Phone: (512) 757-6000.', [contactResult])).toBe(true);
  expect(r.labelsMatch('Issued to Rose Gonzalez (membership number Andy Young).', [contactResult])).toBe(false);
  expect(r.labelsMatch('membership MEM-9999 confirmed.', [contactResult])).toBe(false);
  expect(r.labelsMatch('Found them, email bob@edge.com.', [contactResult])).toBe(false);
  expect(r.labelsMatch('credit ID 003ZZZ0000000000AA created.', [issueResult])).toBe(false);
  expect(r.labelsMatch('I found the contact record associated with the membership number you provided.', [contactResult])).toBe(true);
  expect(r.labelsMatch('Anything goes with no results.', [])).toBe(true);
  expect(r.labelsMatch('Issued (membership number MEM-1001, credit record ID a05g500000Dg3QDAAZ).', [contactResult, issueResult])).toBe(true);
});

// Live 09 shape (2026-11-05): a sentence-medial citation must not swallow
// the sentence period plus the next sentence's first word — "MEM-1001.
// The ..." cites MEM-1001, not "MEM-1001. The".
const flowCustomerResult = {
  action: 'Get_Customer_From_Email_or_Membership_Number', status: 'SUCCESS',
  arguments: { customerMembershipNumber: 'MEM-1001' },
  outputs: {
    contactId: '003g500000RnDPcAAN',
    contactRecord: { Id: '003g500000RnDPcAAN', Name: 'Rose Gonzalez', tubot__Membership_Number__c: 'MEM-1001' },
  },
};

test('labelsMatch accepts sentence-medial citations without swallowing the next sentence', () => {
  const r = runtime();
  expect(r.labelsMatch('I found the contact record with membership number MEM-1001. The Contact ID is 003g500000RnDPcAAN.', [contactResult])).toBe(true);
  expect(r.labelsMatch('I found the contact record with membership number MEM-1001. The Contact ID is 003g500000RnDPcAAN.', [flowCustomerResult])).toBe(true);
});

// Live 06 shape (2026-11-05): the two-word extension is case-sensitive —
// "membership number 10002777 with ..." cites 10002777, while a wrong
// capitalized name ("membership number Andy Young") is still flagged.
test('labelsMatch never swallows lowercase prose after a numeric value', () => {
  const r = runtime();
  const numeric = {
    action: 'QueryRecords', status: 'SUCCESS',
    arguments: { membershipNumber: '10002777' },
    outputs: { Id: '003gK000019ySPbQAM', Name: 'Aarika Jaray' },
  };
  expect(r.labelsMatch('issued to membership number 10002777 with credit ID a05g500000Dg3QDAAZ.', [numeric, issueResult])).toBe(true);
  expect(r.labelsMatch('Issued to Rose Gonzalez (membership number Andy Young).', [contactResult])).toBe(false);
});

test('replySyntheticLeak flags substitutes and confabulated shapes', () => {
  const r = groundedRuntime();
  r.activeState.piiMap = [{ original: 'Andy Young', synthetic: 'Person 816d89a0fe634c4a', type: 'PERSON' }];
  expect(r.replySyntheticLeak('(membership number Person 816d89a0fe634c4a)', {}, [contactResult])).toBe(true);
  expect(r.replySyntheticLeak('contact Person 0011223344556677 here', {}, [contactResult])).toBe(true);
  expect(r.replySyntheticLeak('I found Rose Gonzalez (MEM-1001).', {}, [contactResult])).toBe(false);
  expect(r.replySyntheticLeak('Done.', {}, [])).toBe(false);
  expect(r.replySyntheticLeak(
    'see Person 0011223344556677',
    { n: { value: 'ref Person 0011223344556677' } },
    [],
  )).toBe(false);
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
