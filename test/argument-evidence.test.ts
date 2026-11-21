import { expect, test } from 'bun:test';
import { ungroundedValues } from '../cli/schema.ts';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

const CONFIG = 'Coral Cloud Employee Agent helps employees with resort enquiries';

test('pure: invented numbers and identifiers are ungrounded', () => {
  expect(ungroundedValues({ amount: 50 }, ['issue resort credits'])).toEqual(['amount']);
  expect(ungroundedValues({ contactid: '003g500000RnDPdAAN' }, ['issue resort credits'])).toEqual(['contactid']);
  expect(ungroundedValues({ amount: 50, contactid: '003g500000RnDPdAAN' }, ['issue resort credits'])).toEqual(['amount', 'contactid']);
});

test('pure: digit runs inside timestamps and record IDs do not ground numbers', () => {
  // Observed live 2026-11-05: amount 0 dispatched on timestamp evidence
  // ("000" coerces to 0), orphaning $0 rows; same hole grounded the
  // repair-spiraled amount 15 from a clock time.
  const stampy = ['2026-11-05T03:34:03.000+0000', 'contact 003Ru000017b4rLIAQ', '21:15:14'];
  expect(ungroundedValues({ amount: 0 }, stampy)).toEqual(['amount']);
  expect(ungroundedValues({ amount: 15 }, stampy)).toEqual(['amount']);
  expect(ungroundedValues({ amount: 3 }, stampy)).toEqual(['amount']);
  expect(ungroundedValues({ amount: 2026 }, stampy)).toEqual(['amount']);
  // Standalone numbers still ground: utterances, prior-result amounts, $ forms.
  expect(ungroundedValues({ amount: 0 }, ['set amount 0'])).toEqual([]);
  expect(ungroundedValues({ amount: 37 }, ['issue $37 credit'])).toEqual([]);
  expect(ungroundedValues({ amount: 37 }, ['{"Amount__c": 37}'])).toEqual([]);
  expect(ungroundedValues({ amount: 1000 }, ['issue 1,000 credits'])).toEqual([]);
});

test('pure: values traceable to text are grounded', () => {
  expect(ungroundedValues({ amount: 500 }, ['issue a 500 resort credit'])).toEqual([]);
  expect(ungroundedValues({ amount: 19.99 }, ['credit of 19.99'])).toEqual([]);
  expect(ungroundedValues({ contactid: '003g500000RnDPdAAN' }, ['to contact 003g500000RnDPdAAN'])).toEqual([]);
  expect(ungroundedValues({ email: 'redware@duck.com' }, ['redware@duck.com'])).toEqual([]);
  expect(ungroundedValues({ email: 'redware@duck.com' }, ['my email is redware@duck.com']).length).toBe(0);
});

test('pure: short plain strings are left to model inference, identifiers are not', () => {
  expect(ungroundedValues({ activity: 'spa' }, ['I want a massage'])).toEqual([]);
  expect(ungroundedValues({ code: 'A12' }, ['no codes here'])).toEqual(['code']);
  expect(ungroundedValues({ membership: '12345' }, ['memberLookup'])).toEqual(['membership']);
});

test('pure: multi-token values need word overlap, clock dates are accepted', () => {
  expect(ungroundedValues({ location: 'Coral Cloud Resorts' }, [CONFIG])).toEqual([]);
  expect(ungroundedValues({ location: 'Atlantis Resort' }, [CONFIG])).toEqual(['location']);
  expect(ungroundedValues({ query: 'Find all open Opportunities' }, ['show me sales'])).toEqual(['query']);
  expect(ungroundedValues({ query: 'Find all open Opportunities' }, ['find all open opportunities please'])).toEqual([]);
  expect(ungroundedValues({ day: '2026-10-09' }, ['tomorrow'], ['2026-10-08', '2026-10-09', '2026-10-07'])).toEqual([]);
  expect(ungroundedValues({ day: '2031-01-01' }, ['tomorrow'], ['2026-10-08', '2026-10-09', '2026-10-07'])).toEqual(['day']);
});

test('pure: ISO dates derived from month+day mentions are grounded', () => {
  // Production Check_Weather carries dateToCheck as String (Date-typed
  // invocable vars GACK the deploy), so the inferred ISO value must ground
  // against the utterance's month+day evidence, not a literal ISO echo.
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['weather for 9 of december'])).toEqual([]);
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['weather for 9th of december'])).toEqual([]);
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['Check the weather for December 9'])).toEqual([]);
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['weather Dec 9'])).toEqual([]);
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['weather for 09 december'])).toEqual([]);
  // Year is clock-inferred (like relative dates); month+day evidence suffices.
  expect(ungroundedValues({ dateToCheck: '2027-12-09' }, ['weather for 9 of december'])).toEqual([]);
});

test('pure: ISO dates without month+day evidence stay ungrounded', () => {
  expect(ungroundedValues({ dateToCheck: '2026-12-25' }, ['weather for 9 of december'])).toEqual(['dateToCheck']);
  expect(ungroundedValues({ dateToCheck: '2026-11-09' }, ['weather for 9 of december'])).toEqual(['dateToCheck']);
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['weather please'])).toEqual(['dateToCheck']);
  // Proximity leniency: month+day near each other ground even when the digit
  // might be another quantity; far-apart coincidences do not (see below).
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['issue a 9 credit in december'])).toEqual([]);
  // Day digits embedded in longer numbers do not count ("912" is not day 9).
  expect(ungroundedValues({ dateToCheck: '2026-12-09' }, ['call 912 on december'])).toEqual(['dateToCheck']);
  // Month and day far apart are unrelated mentions, not one date.
  expect(ungroundedValues({ dateToCheck: '2026-05-09' }, ['may I have the weather for the ninth of december please'])).toEqual(['dateToCheck']);
});

test('pure: nesting attributes to the top field; non-strings skipped', () => {
  expect(ungroundedValues({ record: { id: '003g500000RnDPdAAN' } }, ['id 003g500000RnDPdAAN'])).toEqual([]);
  expect(ungroundedValues({ record: { id: '003g500000RnDPdAAN' } }, ['no ids'])).toEqual(['record']);
  expect(ungroundedValues({ flag: true, note: '', missing: null }, ['nothing'])).toEqual([]);
});

const action: any = {
  id: 'Issue_Resort_Credit', target: 'flow://Issue_Resort_Credit', class: 'C', gate: 'true',
  inputs: { amount: { 'lightning:type': 'lightning__numberType' }, contactid: { 'lightning:type': 'lightning__textType' } },
  outputs: {}, bindings: { amount: { model: true }, contactid: { model: true } }, writes: {}, faults: [],
  inputSchema: { type: 'object', properties: { amount: { type: 'number' }, contactid: { type: 'string' } }, required: ['amount', 'contactid'], additionalProperties: false },
};
function runtimeFor(provider: string) {
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: { planner: {}, topics: [] }, policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', actions: { Issue_Resort_Credit: action } } };
  return new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any,
    { provider, model: 'test-model', call: async () => { throw new Error('UNUSED'); } } as any, { mode: 'local-live', seed: 'evidence-test' } as any);
}
const sessionFor = (clientInput: string, history: any[] = [], outputs: any = null): any => ({
  working: { turn: { clientInput, phases: { phase5_execution_synthesis: { toolRounds: outputs ? [{ invocation: { result: { outputs } } }] : [] } } } },
  history, timeZone: 'UTC', variables: {}, activeSubagent: 'x', activeTopic: 'y',
});

test('wiring: PII-masked args restore to originals before grounding', async () => {
  const live = runtimeFor('google') as any;
  live.integrations = {
    restore: (_s: any, v: any) =>
      v && typeof v === 'object'
        ? Object.fromEntries(
            Object.entries(v).map(([k, x]) => [k, x === '95f7b0bd904c4197' ? 'MEM-1001' : x]),
          )
        : v,
  };
  const s = sessionFor('issue a 37 resort credit to membership number MEM-1001');
  await live.validateArguments(action, s, { amount: 37, contactid: '95f7b0bd904c4197' });
  const bare = runtimeFor('google') as any;
  await expect(bare.validateArguments(action, s, { amount: 37, contactid: '95f7b0bd904c4197' })).rejects.toThrow(
    'ACTION_ARGUMENT_UNGROUNDED:contactid',
  );
});

test('wiring: String-typed date args ground inferred ISO dates from month+day', async () => {
  const stringDateAction: any = {
    id: 'Check_Weather', target: 'apex://CheckWeatherNC', class: 'C', gate: 'true',
    inputs: { dateToCheck: { 'lightning:type': 'lightning__textType', required: true } },
    outputs: {}, bindings: { dateToCheck: { model: true } }, writes: {}, faults: [],
    inputSchema: { type: 'object', properties: { dateToCheck: { type: 'string' } }, required: ['dateToCheck'], additionalProperties: false },
  };
  const content: any = { engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: { planner: {}, topics: [] }, policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', actions: { Check_Weather: stringDateAction } } };
  const live = new Runtime({ ...content, bundleHash: hash(content) } as any, { version: 'test-cel' } as any, null as any,
    { provider: 'google', model: 'test-model', call: async () => { throw new Error('UNUSED'); } } as any, { mode: 'local-live', seed: 'evidence-test' } as any) as any;
  await live.validateArguments(stringDateAction, sessionFor('weather for 9 of december'), { dateToCheck: '2026-12-09' });
  await expect(live.validateArguments(stringDateAction, sessionFor('weather for 9 of december'), { dateToCheck: '2026-12-25' }))
    .rejects.toThrow('ACTION_ARGUMENT_UNGROUNDED:dateToCheck');
});

test('wiring: all providers reject invented args; evidenced args pass', async () => {
  const live = runtimeFor('google') as any, scripted = runtimeFor('scripted') as any;
  const invented = { amount: 50, contactid: '003g500000RnDPdAAN' };
  const bare = sessionFor('issue resort credits');
  await expect(live.validateArguments(action, bare, invented)).rejects.toThrow('ACTION_ARGUMENT_UNGROUNDED:amount,contactid');
  await expect(scripted.validateArguments(action, bare, invented)).rejects.toThrow('ACTION_ARGUMENT_UNGROUNDED:amount,contactid');
  await live.validateArguments(action, sessionFor('issue a 300 resort credit to 003g500000RnDPdAAN'), { amount: 300, contactid: '003g500000RnDPdAAN' });
  await live.validateArguments(action, sessionFor('issue 300 credits', [{ user: 'my id is 003g500000RnDPdAAN' }]), { amount: 300, contactid: '003g500000RnDPdAAN' });
  await live.validateArguments(action, sessionFor('issue 300 credits', [], { id: '003g500000RnDPdAAN' }), { amount: 300, contactid: '003g500000RnDPdAAN' });
});
