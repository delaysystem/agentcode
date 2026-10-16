import { expect, test } from 'bun:test';
import { tryBase64, unwrapBase64Source } from '../cli/base64-source.ts';

// Stub parser: "clean" iff the text looks like mapping YAML. The real
// tree-sitter integration is covered live (dev session create from a saved
// double-encoded snapshot); these pin the unwrap loop semantics.
const stubParse = (t: string) => ({ rootNode: { text: t } });
const stubClean = (r: any) => typeof r.text === 'string' && r.text.startsWith('system:');
const b64 = (s: string) => Buffer.from(s).toString('base64');
const PLAIN = 'system:\n  instructions: "x"\n';

test('tryBase64 decodes single-line base64 only', () => {
  expect(tryBase64(b64('hello'))).toBe('hello');
  expect(tryBase64(PLAIN)).toBeNull();
  expect(tryBase64('%%{[not base64')).toBeNull();
  expect(tryBase64('abc')).toBeNull();
  expect(tryBase64('')).toBeNull();
});

test('unwrap accepts single-encoded source', () => {
  const out = unwrapBase64Source(b64(PLAIN), stubParse, stubClean);
  expect(out?.text).toBe(PLAIN);
});

test('unwrap accepts double-encoded source (real Salesforce shape)', () => {
  const out = unwrapBase64Source(b64(b64(PLAIN)), stubParse, stubClean);
  expect(out?.text).toBe(PLAIN);
});

test('unwrap accepts triple-encoded source within default rounds', () => {
  const out = unwrapBase64Source(b64(b64(b64(PLAIN))), stubParse, stubClean);
  expect(out?.text).toBe(PLAIN);
});

test('unwrap gives up past max rounds', () => {
  const quad = b64(b64(b64(b64(PLAIN))));
  expect(unwrapBase64Source(quad, stubParse, stubClean)).toBeNull();
  expect(unwrapBase64Source(quad, stubParse, stubClean, 4)?.text).toBe(PLAIN);
});

test('unwrap rejects undecodable and never-clean sources', () => {
  expect(unwrapBase64Source(PLAIN, stubParse, stubClean)).toBeNull();
  expect(unwrapBase64Source('%%{[not base64', stubParse, stubClean)).toBeNull();
  expect(unwrapBase64Source(b64('%%{still garbage'), stubParse, stubClean)).toBeNull();
});
