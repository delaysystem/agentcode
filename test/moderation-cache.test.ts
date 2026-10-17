import { expect, test } from 'bun:test';
import { clearModerationCache, moderationCacheKey, wrapModerateWithCache } from '../cli/moderation-cache.ts';

const settings = (patch: Record<string, unknown> = {}) => ({
  laya: false, routingRules: '', inputPii: false, inputToxicity: true, outputPii: false,
  outputToxicity: true, fuseInference: false, trustAllowDegraded: false, trustFastNer: true, ...patch,
});
const session = (patch: Record<string, unknown> = {}) =>
  ({ tenant: 'tenant-a', id: 'session-1', integrations: settings(), ...patch } as any);

function pipeline(behavior: (text: string) => void = () => {}) {
  let calls = 0;
  const seen: string[] = [];
  const self = {
    calls: () => calls, seen,
    moderate: async (_s: any, text: string, _lane: 'input' | 'output') => { calls++; seen.push(text); behavior(text); },
  };
  wrapModerateWithCache(self);
  return self;
}

test('moderation cache records a computed allow and replays it without a second check', async () => {
  clearModerationCache();
  const p = pipeline();
  const s = session();
  await p.moderate(s, 'hello world', 'input');
  await p.moderate(s, 'hello world', 'input');
  expect(p.calls()).toBe(1);
});

test('moderation cache keys lane, tenant, and exact text', async () => {
  clearModerationCache();
  const p = pipeline();
  const s = session();
  await p.moderate(s, 'same', 'input');
  await p.moderate(s, 'same', 'output');
  await p.moderate(s, 'same ', 'input');
  await p.moderate(session({ tenant: 'tenant-b' }), 'same', 'input');
  expect(p.calls()).toBe(4);
  expect(moderationCacheKey('a', 'input', 'x')).not.toBe(moderationCacheKey('a', 'output', 'x'));
  expect(moderationCacheKey('a', 'input', 'x')).not.toBe(moderationCacheKey('b', 'input', 'x'));
});

test('moderation cache never records a block: every retry recomputes', async () => {
  clearModerationCache();
  let attempts = 0;
  const p = pipeline(() => { attempts++; if (attempts === 1) throw new Error('TOXICITY_INPUT_BLOCKED'); });
  const s = session();
  await expect(p.moderate(s, 'toxic?', 'input')).rejects.toThrow('TOXICITY_INPUT_BLOCKED');
  await p.moderate(s, 'toxic?', 'input');
  expect(p.calls()).toBe(2);
});

test('moderation cache bypasses degraded sessions entirely', async () => {
  clearModerationCache();
  const p = pipeline();
  const degraded = session({ integrations: settings({ trustAllowDegraded: true }) });
  await p.moderate(degraded, 'repeat', 'input');
  await p.moderate(degraded, 'repeat', 'input');
  expect(p.calls()).toBe(2);
  // Nothing was recorded: a strict session still computes its check.
  await p.moderate(session(), 'repeat', 'input');
  expect(p.calls()).toBe(3);
});

test('moderation cache bypasses disabled lanes without recording', async () => {
  clearModerationCache();
  let calls = 0;
  const self = {
    calls: () => calls,
    moderate: async (_s: any, _text: string, _lane: 'input' | 'output') => { calls++; },
  };
  wrapModerateWithCache(self);
  const off = session({ integrations: settings({ inputToxicity: false }) });
  await self.moderate(off, 'unguarded', 'input');
  await self.moderate(off, 'unguarded', 'input');
  expect(calls).toBe(2);
  // The disabled-lane pass recorded nothing: enabling still computes.
  await self.moderate(session(), 'unguarded', 'input');
  expect(calls).toBe(3);
});

test('moderation cache wrap is idempotent and resettable', async () => {
  clearModerationCache();
  let calls = 0;
  const self = { moderate: async () => { calls++; } };
  wrapModerateWithCache(self as any);
  wrapModerateWithCache(self as any);
  await (self as any).moderate(session(), 't', 'input');
  expect(calls).toBe(1);
  await (self as any).moderate(session(), 't', 'input');
  expect(calls).toBe(1);
  clearModerationCache();
  await (self as any).moderate(session(), 't', 'input');
  expect(calls).toBe(2);
});

test('moderation cache evicts oldest entries past the cap', async () => {
  clearModerationCache();
  const p = pipeline();
  const s = session();
  for (let i = 0; i < 600; i++) await p.moderate(s, 'text-' + i, 'input');
  expect(p.calls()).toBe(600);
  await p.moderate(s, 'text-599', 'input');
  expect(p.calls()).toBe(600);
  await p.moderate(s, 'text-0', 'input');
  expect(p.calls()).toBe(601);
});
