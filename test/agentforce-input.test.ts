import { expect, test } from 'bun:test';
import { recordInfoBoundary, expandRecordInfos, normalizeActionSchema } from '../cli/agentforce-input.ts';
import { schemaMatches } from '../cli/schema.ts';

// Production shape: dispatch expands against actionFunction parameters,
// i.e. normalize(recordInfoBoundary(raw)). Markers must survive normalize.
const productionParams = (raw: any) => normalizeActionSchema(recordInfoBoundary(raw));

const bulkInputSchema = () => ({
  type: 'object',
  required: ['amount', 'contactRecords'],
  properties: {
    amount: { title: 'amount', description: 'The resort credit amount', 'lightning:type': 'lightning__numberType' },
    contactRecords: {
      title: 'contactRecords', description: 'The list of contacts', maxItems: 2000,
      items: { 'lightning:type': 'lightning__recordInfoType', 'lightning:sObjectInfo': { apiName: 'Contact' } },
      'lightning:type': 'lightning__listType',
    },
  },
});

test('recordInfoBoundary rewrites recordInfo nodes to ID strings, keeping apiName markers', () => {
  const out = recordInfoBoundary(bulkInputSchema());
  expect(out.properties.amount).toEqual(bulkInputSchema().properties.amount);
  const list = out.properties.contactRecords;
  expect(list.maxItems).toBe(2000);
  expect(list.items.anyOf[0]).toEqual({ type: 'string', pattern: expect.stringContaining('18}') });
  expect(list.items.anyOf[1].type).toBe('object');
  expect(list.items['x-recordInfo']).toEqual({ apiName: 'Contact' });
  expect(list.items['lightning:type']).toBeUndefined();
});

test('recordInfoBoundary rewrites single recordInfo nodes and $refs', () => {
  const out = recordInfoBoundary({ properties: { rec: { 'lightning:type': 'lightning__recordInfoType', 'lightning:sObjectInfo': { apiName: 'Lead' } } } });
  expect(out.properties.rec.anyOf[0].type).toBe('string');
  expect(out.properties.rec.anyOf[1].type).toBe('object');
  expect(out.properties.rec['x-recordInfo']).toEqual({ apiName: 'Lead' });
  const ref = recordInfoBoundary({ properties: { rec: { $ref: '#/$defs/lightning__recordInfoType' } } });
  expect(ref.properties.rec.anyOf[0].type).toBe('string');
  expect(ref.properties.rec['x-recordInfo']).toBeUndefined();
});

test('recordInfoBoundary leaves other schemas untouched', () => {
  const schema = { type: 'object', properties: { q: { type: 'string' }, n: { 'lightning:type': 'lightning__numberType' } } };
  expect(recordInfoBoundary(schema)).toEqual(schema);
});

test('expandRecordInfos expands ID strings at marked paths', () => {
  const params = productionParams(bulkInputSchema());
  const args = { amount: 37, contactRecords: ['003xx000004DGb2AAG', '003xx000004DGb2AAH'] };
  expect(expandRecordInfos(params, args)).toEqual({
    amount: 37,
    contactRecords: [
      { sObjectInfo: { apiName: 'Contact' }, id: '003xx000004DGb2AAG' },
      { sObjectInfo: { apiName: 'Contact' }, id: '003xx000004DGb2AAH' },
    ],
  });
});

test('boundary validation accepts both ID strings and full record objects', async () => {
  const params = productionParams(bulkInputSchema());
  const ids = { amount: 37, contactRecords: ['003xx000004DGb2AAG', '003xx000004DGb2AAH'] };
  const objs = { amount: 37, contactRecords: [{ sObjectInfo: { apiName: 'Contact' }, id: '003xx000004DGb2AAG' }] };
  expect(await schemaMatches(params, ids, async () => true)).toBe(true);
  expect(await schemaMatches(params, objs, async () => true)).toBe(true);
  expect(await schemaMatches(params, { amount: 37, contactRecords: [{ nope: 1 }] }, async () => true)).toBe(false);
});

test('expandRecordInfos passes full objects and unmarked values through', () => {
  const params = productionParams(bulkInputSchema());
  const full = { sObjectInfo: { apiName: 'Contact' }, id: '003xx000004DGb2AAG', title: 'Ada' };
  expect(expandRecordInfos(params, { amount: 37, contactRecords: [full] }).contactRecords).toEqual([full]);
  expect(expandRecordInfos(params, { amount: 37, contactRecords: [] }).contactRecords).toEqual([]);
  expect(expandRecordInfos(params, { amount: 37 })).toEqual({ amount: 37 });
});
