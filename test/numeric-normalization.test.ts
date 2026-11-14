import { expect, test } from 'bun:test';
import { isNumericInputSchema, normalizeActionSchema, normalizeNumericArguments, normalizeNumericValue } from '../cli/agentforce-input.ts';
import { schemaMatches } from '../cli/schema.ts';

// Live shape: Issue_Resort_Credit.amount is DOUBLE; the model quoted it
// ("61") and schema validation failed the turn twice, then repair
// spiraled to a wrong amount. Quoted numerics are unambiguous: bind
// them as numbers. Non-numeric strings still fail loud.
const creditParams = () =>
  normalizeActionSchema({
    type: 'object',
    required: ['amount', 'contactid'],
    additionalProperties: false,
    properties: {
      amount: { 'lightning:type': 'lightning__numberType', type: 'number' },
      contactid: { 'lightning:type': 'lightning__textType', type: 'string' },
    },
  });

test('isNumericInputSchema detects number/integer shapes only', () => {
  expect(isNumericInputSchema({ type: 'number' })).toBe(true);
  expect(isNumericInputSchema({ type: 'integer' })).toBe(true);
  expect(isNumericInputSchema({ 'lightning:type': 'lightning__numberType' })).toBe(true);
  expect(isNumericInputSchema({ 'lightning:type': 'lightning__integerType' })).toBe(true);
  expect(isNumericInputSchema({ type: 'string' })).toBe(false);
  expect(isNumericInputSchema({ 'lightning:type': 'lightning__textType' })).toBe(false);
  expect(isNumericInputSchema({ 'lightning:type': 'lightning__dateType' })).toBe(false);
  expect(isNumericInputSchema(null)).toBe(false);
});

test('normalizeNumericValue coerces unambiguous numerics only', () => {
  expect(normalizeNumericValue('61', false)).toBe(61);
  expect(normalizeNumericValue(' 61.5 ', false)).toBe(61.5);
  expect(normalizeNumericValue('-3', false)).toBe(-3);
  expect(normalizeNumericValue('61', true)).toBe(61);
  expect(normalizeNumericValue('61.5', true)).toBeNull();
  expect(normalizeNumericValue('abc', false)).toBeNull();
  expect(normalizeNumericValue('', false)).toBeNull();
  expect(normalizeNumericValue('6bc24892416445e4', false)).toBeNull();
});

test('normalizeNumericArguments coerces quoted numbers, leaves strings alone', () => {
  const out: any = normalizeNumericArguments(creditParams(), { amount: '61', contactid: '003Ru000017b4rLIAQ' });
  expect(out).toEqual({ amount: 61, contactid: '003Ru000017b4rLIAQ' });
});

test('normalized args pass schema validation (the turn contract)', async () => {
  const schema = creditParams();
  const before = { amount: '61', contactid: '003Ru000017b4rLIAQ' };
  expect(await schemaMatches(schema, before, async () => false)).toBe(false);
  const after = normalizeNumericArguments(schema, before);
  expect(await schemaMatches(schema, after, async () => false)).toBe(true);
});
