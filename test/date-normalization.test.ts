import { expect, test } from 'bun:test';
import { hash } from '../cli/common.ts';
import { Runtime } from '../cli/runtime.ts';
import { schemaMatches } from '../cli/schema.ts';
import { turnClock } from '../cli/time-context.ts';
import { isDateInputSchema, normalizeActionSchema, normalizeDateArguments, normalizeDateValue } from '../cli/agentforce-input.ts';

const clock = { relativeDates: { today: '2026-10-28', tomorrow: '2026-10-29', yesterday: '2026-10-27' } } as any;

// Deployed sdo2 CheckWeather shape: one required DATE param.
const weatherParams = () =>
  normalizeActionSchema({
    type: 'object',
    required: ['dateToCheck'],
    additionalProperties: false,
    properties: { dateToCheck: { 'lightning:type': 'lightning__dateType' } },
  });
const jsPattern = async (pattern: string, value: string) => new RegExp(pattern).test(value);

test('normalizeDateValue shapes unambiguous spellings to yyyy-MM-dd', () => {
  const cases: [unknown, string][] = [
    ['2026-11-01', '2026-11-01'],
    ['  2026-11-01  ', '2026-11-01'],
    ['1/nov/2026', '2026-11-01'],
    ['1/Nov/2026', '2026-11-01'],
    ['1-Nov-2026', '2026-11-01'],
    ['9 of December 2026', '2026-12-09'],
    ['9th of december 2026', '2026-12-09'],
    ['1st of November, 2026', '2026-11-01'],
    ['1 November 2026', '2026-11-01'],
    ['1st november 2026', '2026-11-01'],
    ['November 1, 2026', '2026-11-01'],
    ['Nov 1, 2026', '2026-11-01'],
    ['Nov. 1, 2026', '2026-11-01'],
    ['november 1 2026', '2026-11-01'],
    ['Sept 5, 2026', '2026-09-05'],
    ['2026 Nov 1', '2026-11-01'],
    ['2026-11-1', '2026-11-01'],
    ['2026/11/01', '2026-11-01'],
    ['2026-11-01T00:00:00.000Z', '2026-11-01'],
    ['2024-02-29', '2024-02-29'],
    ['25/11/2026', '2026-11-25'],
    ['11/25/2026', '2026-11-25'],
  ];
  for (const [input, expected] of cases) expect(normalizeDateValue(input, clock)).toBe(expected);
});

test('normalizeDateValue resolves relative words against the turn clock', () => {
  expect(normalizeDateValue('tomorrow', clock)).toBe('2026-10-29');
  expect(normalizeDateValue(' Today ', clock)).toBe('2026-10-28');
  expect(normalizeDateValue('YESTERDAY', clock)).toBe('2026-10-27');
  expect(normalizeDateValue('tomorrow', null)).toBeNull();
});

test('normalizeDateValue refuses to guess: ambiguous, invalid, and year-less stay null', () => {
  const bad: unknown[] = [
    '01/11/2026', // Nov 1 to one locale, Jan 11 to another
    '11/01/2026',
    '13/13/2026',
    '32 Nov 2026',
    'Nov 32, 2026',
    '1 Nov', // no year: never assume one
    'Nov 2026',
    '2026',
    '1/11/26',
    'not a date',
    '',
    'November 6, 2125, probably',
    20261101,
    null,
    undefined,
    { date: '2026-11-01' },
  ];
  for (const input of bad) expect(normalizeDateValue(input, clock)).toBeNull();
});

test('isDateInputSchema recognizes raw, normalized, and $ref date nodes only', () => {
  const params = weatherParams();
  expect(isDateInputSchema({ 'lightning:type': 'lightning__dateType' })).toBe(true);
  expect(isDateInputSchema(params.properties.dateToCheck)).toBe(true);
  expect(isDateInputSchema({ $ref: '#/$defs/lightning__dateType' })).toBe(true);
  expect(isDateInputSchema({ type: 'string' })).toBe(false);
  expect(isDateInputSchema({ 'lightning:type': 'lightning__textType' })).toBe(false);
  expect(isDateInputSchema(null)).toBe(false);
});

test('normalizeDateArguments normalizes date params without touching anything else', () => {
  const params = normalizeActionSchema({
    type: 'object',
    properties: {
      dateToCheck: { 'lightning:type': 'lightning__dateType' },
      location: { 'lightning:type': 'lightning__textType' },
      dates: { type: 'array', items: { 'lightning:type': 'lightning__dateType' } },
      count: { 'lightning:type': 'lightning__numberType' },
    },
  });
  const args = { dateToCheck: '1/nov/2026', location: '1/nov/2026', dates: ['Nov 2, 2026', '2026-11-03'], count: 2 };
  const out = normalizeDateArguments(params, args, clock);
  expect(out).toEqual({ dateToCheck: '2026-11-01', location: '1/nov/2026', dates: ['2026-11-02', '2026-11-03'], count: 2 });
  expect(args.dateToCheck).toBe('1/nov/2026');
  expect(normalizeDateArguments(params, { dateToCheck: '01/11/2026' }, clock)).toEqual({ dateToCheck: '01/11/2026' });
});

test('boundary: the raw model spelling fails the DATE pattern, the normalized value passes', async () => {
  const params = weatherParams();
  expect(await schemaMatches(params, { dateToCheck: '1/nov/2026' }, jsPattern)).toBe(false);
  const normalized = normalizeDateArguments(params, { dateToCheck: '1/nov/2026' }, clock);
  expect(normalized).toEqual({ dateToCheck: '2026-11-01' });
  expect(await schemaMatches(params, normalized, jsPattern)).toBe(true);
  // Canonical shapes pass through untouched; impossible months still fail loud at the pattern.
  expect(normalizeDateValue('2026-13-01', clock)).toBe('2026-13-01');
  expect(normalizeDateValue('2026-02-30', clock)).toBe('2026-02-30');
  expect(await schemaMatches(params, { dateToCheck: '2026-13-01' }, jsPattern)).toBe(false);
});

const action: any = {
  id: 'Check_Weather', target: 'apex://CheckWeather', class: 'C', gate: 'true',
  inputs: { dateToCheck: { 'lightning:type': 'lightning__dateType', required: true } },
  outputs: {}, bindings: { dateToCheck: { model: true } }, writes: {}, faults: [],
};
function runtimeFor() {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: { planner: {}, topics: [] },
    policy: { simulationOnly: true, synthetic: true, executionMode: 'local-live', actions: { Check_Weather: action } },
  };
  // RegExp-backed CEL stand-in: real pattern semantics without the CEL engine.
  const cel: any = {
    version: 'test-cel',
    evaluate: async (source: string, variables: Record<string, unknown>) => {
      const pattern = JSON.parse(source.slice(source.indexOf('.matches(') + 9, -1));
      const ok = new RegExp(pattern).test(String((variables as any).formatValue));
      return { celOutcome: ok ? 'TRUE' : 'FALSE', durationUs: 0 };
    },
  };
  const runtime = new Runtime({ ...content, bundleHash: hash(content) } as any, cel, null as any,
    { provider: 'scripted', model: 'test-model', call: async () => { throw new Error('UNUSED'); } } as any,
    { mode: 'local-live', seed: 'date-normalization-test' } as any) as any;
  runtime.reset();
  return runtime;
}
const sessionFor = (clientInput: string): any => ({
  working: { turn: { clientInput, phases: { phase5_execution_synthesis: { toolRounds: [] } } } },
  history: [], timeZone: 'UTC', variables: {}, activeSubagent: 'x', activeTopic: 'y',
});

test('wiring: validateArguments accepts raw and relative date spellings', async () => {
  const live = runtimeFor();
  await live.validateArguments(action, sessionFor('weather for 1/nov/2026'), { dateToCheck: '1/nov/2026' });
  await live.validateArguments(action, sessionFor('weather for 1/nov/2026'), { dateToCheck: 'November 1, 2026' });
  await live.validateArguments(action, sessionFor('weather for 1/nov/2026'), { dateToCheck: '2026-11-01' });
  await live.validateArguments(action, sessionFor('weather tomorrow'), { dateToCheck: 'tomorrow' });
  const expected = turnClock(live.started, 'UTC').relativeDates.tomorrow;
  expect(normalizeDateValue('tomorrow', turnClock(live.started, 'UTC'))).toBe(expected);
});

test('wiring: ambiguous and wrong dates still fail loud', async () => {
  const live = runtimeFor();
  await expect(live.validateArguments(action, sessionFor('weather for 1/nov/2026'), { dateToCheck: '01/11/2026' }))
    .rejects.toThrow('ACTION_ARGUMENT_SCHEMA_INVALID');
  await expect(live.validateArguments(action, sessionFor('weather tomorrow'), { dateToCheck: '2030-01-01' }))
    .rejects.toThrow('RELATIVE_DATE_ARGUMENT_MISMATCH');
});
