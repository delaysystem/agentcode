import { expect, test } from 'bun:test';
import { schemaMatches } from '../cli/schema.ts';
import { normalizeActionSchema } from '../cli/agentforce-input.ts';

const neverPattern = async () => false;

test('multipleOf tolerates float granularity below the value magnitude (Salesforce 1e-34)', async () => {
  // Exact shape from Issue_Resort_Credit input schema.json: Number fields
  // carry multipleOf 1.0E-34; raw `value % multipleOf` rejects every value.
  const salesforce = normalizeActionSchema({
    required: ['amount', 'contactid'],
    properties: {
      amount: { title: 'amount', multipleOf: 1.0e-34, 'lightning:type': 'lightning__numberType' },
      contactid: { title: 'contactid', 'lightning:type': 'lightning__textType' },
    },
  });
  expect(await schemaMatches(salesforce, { amount: 300, contactid: '003g500000RnDPdAAN' }, neverPattern)).toBe(true);
  expect(await schemaMatches(salesforce, { amount: 0, contactid: '003g500000RnDPdAAN' }, neverPattern)).toBe(true);
  expect(await schemaMatches(salesforce, { amount: 19.99, contactid: '003g500000RnDPdAAN' }, neverPattern)).toBe(true);
});

test('multipleOf still rejects genuine violations', async () => {
  expect(await schemaMatches({ type: 'number', multipleOf: 2 }, 7, neverPattern)).toBe(false);
  expect(await schemaMatches({ type: 'number', multipleOf: 2 }, 8, neverPattern)).toBe(true);
  expect(await schemaMatches({ type: 'number', multipleOf: 0.1 }, 0.35, neverPattern)).toBe(false);
  expect(await schemaMatches({ type: 'number', multipleOf: 0.1 }, 0.3, neverPattern)).toBe(true);
});
