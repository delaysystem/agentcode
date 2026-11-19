import { expect, test } from 'bun:test';
// Cache identity for compiled bundles: the runtime asserts the stamped
// irVersion + celEngine on every load, so both ride in the cache key. An
// engine bump must miss (recompile), never serve a bundle the runtime
// would reject with CEL_ENGINE_VERSION_MISMATCH.
import { bundleCacheKey, IR_VERSION } from '../cli/common.ts';

// Real stamps from the 2026-11-19 incident: cached rows carried OLD_ENGINE,
// the redeployed worker asserted NEW_ENGINE, every saved-agent session died.
const OLD_ENGINE = 'n-cel-wasm:25f4c2d9011651d0f07e24ce401057e8009643172203c65cefd7fee7a30809f9';
const NEW_ENGINE = 'n-cel-wasm:887ef6baf222031cd412c307d864242ec2a1de7f453039c887465b1849b9df20';
const BASE = { scope: 'web-v1', source: 'sf-auth/o/Coral@sha', content: 'sha256:abc', actionMode: 'real', celEngine: OLD_ENGINE, irVersion: IR_VERSION };

test('same inputs hash to the same key', () => {
  expect(bundleCacheKey({ ...BASE })).toBe(bundleCacheKey({ ...BASE }));
});

test('engine bump misses instead of serving a rejectable bundle', () => {
  expect(bundleCacheKey({ ...BASE, celEngine: NEW_ENGINE })).not.toBe(bundleCacheKey(BASE));
});

test('IR bump misses', () => {
  expect(bundleCacheKey({ ...BASE, irVersion: '3' })).not.toBe(bundleCacheKey(BASE));
});

test('content, mode, and provider still discriminate', () => {
  expect(bundleCacheKey({ ...BASE, content: 'sha256:def' })).not.toBe(bundleCacheKey(BASE));
  expect(bundleCacheKey({ ...BASE, actionMode: 'console' })).not.toBe(bundleCacheKey(BASE));
  expect(bundleCacheKey({ ...BASE, provider: 'groq' })).not.toBe(bundleCacheKey({ ...BASE, provider: 'google' }));
});

test('omitted optional provider is stable and distinct from a set one', () => {
  expect(bundleCacheKey({ ...BASE, provider: undefined })).toBe(bundleCacheKey(BASE));
  expect(bundleCacheKey({ ...BASE, provider: 'groq' })).not.toBe(bundleCacheKey(BASE));
});
