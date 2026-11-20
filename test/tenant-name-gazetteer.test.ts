import { expect, test } from 'bun:test';
import { matchTenantNames, tenantNameGazetteer } from '../cli/tenant-name-gazetteer.ts';

const sets = {
  first: new Set(['frayda', 'maría', 'alice']),
  last: new Set(['dowsing', 'garcía', 'johnson']),
};

test('matches a lowercase tenant first+last pair with exact offsets', () => {
  const text = 'please contact frayda dowsing about the booking';
  const spans = matchTenantNames(text, sets);
  expect(spans).toHaveLength(1);
  expect(spans[0].text).toBe('frayda dowsing');
  expect(spans[0].type).toBe('PERSON');
  expect(text.slice(spans[0].start, spans[0].end)).toBe('frayda dowsing');
});

test('matches diacritic and casing variants from the tenant data', () => {
  const text = 'maria GARCIA called today';
  const spans = matchTenantNames(text, sets);
  expect(spans.some(span => span.text === 'maria GARCIA')).toBe(true);
});

test('does not mask pairs that are not tenant facts', () => {
  expect(matchTenantNames('please contact john smith about the booking', sets)).toEqual([]);
});

test('does not mask single-name occurrences', () => {
  expect(matchTenantNames('dowsing was mentioned', sets)).toEqual([]);
});

test('missing bindings fail closed to null (no gazetteer, no error)', async () => {
  expect(await tenantNameGazetteer({}, 'tenant', 'org', 'channel')).toBeNull();
});
