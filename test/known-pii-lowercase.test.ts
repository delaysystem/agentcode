import { expect, test } from 'bun:test';
import { IntegrationPipeline, integrationSettings } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

const session = (piiMap: { original: string; synthetic: string; type: string }[]): Session =>
  ({ id: 'known-pii', tenant: 'known-pii-tenant', integrations: integrationSettings({}), piiMap }) as Session;

const pipe = new IntegrationPipeline({} as any);

test('casing variants of a known PII value are substituted', () => {
  const s = session([{ original: 'Alice Johnson', synthetic: 'Person a1b2c3d4e5f60718', type: 'PERSON' }]);
  const out = pipe.protectedKnown(s, { msg: 'please contact alice johnson today' });
  expect(out.msg).toContain('Person a1b2c3d4e5f60718');
  expect(out.msg).not.toContain('alice johnson');
});

test('exact-case values still substitute', () => {
  const s = session([{ original: 'Alice Johnson', synthetic: 'Person a1b2c3d4e5f60718', type: 'PERSON' }]);
  expect(pipe.protectedKnown(s, 'Alice Johnson')).toBe('Person a1b2c3d4e5f60718');
});

test('restore returns the proven original, not the casing variant from the prompt', () => {
  const s = session([{ original: 'Alice Johnson', synthetic: 'Person a1b2c3d4e5f60718', type: 'PERSON' }]);
  const guarded = pipe.protectedKnown(s, 'contact ALICE JOHNSON today');
  expect(pipe.restore(s, guarded)).toBe('contact Alice Johnson today');
});

test('unmapped lowercase text is untouched', () => {
  const s = session([{ original: 'Alice Johnson', synthetic: 'Person a1b2c3d4e5f60718', type: 'PERSON' }]);
  expect(pipe.protectedKnown(s, 'please mark the bill for may')).toBe('please mark the bill for may');
});

test('empty piiMap is a no-op', () => {
  expect(pipe.protectedKnown(session([]), 'alice johnson')).toBe('alice johnson');
});
