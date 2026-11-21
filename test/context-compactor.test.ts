import { expect, test } from 'bun:test';
import { compactContext, isAlreadyMasked } from '../cli/context-compactor.ts';

const REAL_ENVELOPE = [
  'utterance',
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'activeSubagent', 'agent_router', 'activeTopic', 'writable', 'history',
  'assistant', 'Please clarify which supported task you want to run.',
  'user', 'Hello, what can you help me with?',
  'pendingIntents', 'pendingIntentOpener', 'privacyProtection', 'repair',
];

test('full keeps every string unchanged', () => {
  const result = compactContext({ strings: REAL_ENVELOPE, lane: 'input' }, 'full');
  expect(result.strings).toEqual(REAL_ENVELOPE);
  expect(result.dropped).toBe(0);
});

test('no-keys drops structural keys but keeps prose values', () => {
  const result = compactContext({ strings: REAL_ENVELOPE, lane: 'input' }, 'no-keys');
  expect(result.strings).toContain('My name is Alice Johnson and I live at 42 Oak Street, Springfield.');
  expect(result.strings).not.toContain('activeSubagent');
  expect(result.strings).not.toContain('pendingIntentOpener');
  expect(result.dropped).toBeGreaterThanOrEqual(10);
});

test('content-only keeps every entity-bearing string', () => {
  const result = compactContext({ strings: REAL_ENVELOPE, lane: 'input' }, 'content-only');
  for (const entity of ['Alice Johnson', '42 Oak Street', 'Springfield']) {
    expect(result.strings.some((text) => text.includes(entity))).toBe(true);
  }
  expect(result.chars).toBeLessThan(REAL_ENVELOPE.join('\n').length * 0.75);
});

test('state markers and numeric counters are dropped', () => {
  const result = compactContext({ strings: ['facts', 'message_counter', '2', 'local-live', 'greeting',
    'Bob Smith called today'], lane: 'input' }, 'content-only');
  expect(result.strings).toEqual(['Bob Smith called today']);
});

test('content-plus-keys keeps an adjacent key for content values', () => {
  const result = compactContext({ strings: ['utterance', 'Bob Smith called today'], lane: 'input' },
    'content-plus-keys');
  expect(result.strings).toEqual(['utterance', 'Bob Smith called today']);
});

test('isAlreadyMasked detects every synthetic substitute shape', () => {
  expect(isAlreadyMasked('My name is Person 7e672843879a4b0b and I live at c445866d0ec9437b Example Street.')).toBe(true);
  expect(isAlreadyMasked('Organization aaaa1111bbbb2222 hired someone')).toBe(true);
  expect(isAlreadyMasked('email-abcd1234abcd1234@example.invalid')).toBe(true);
  expect(isAlreadyMasked('My name is Alice Johnson and I live at 42 Oak Street.')).toBe(false);
});

test('skip-masked-history drops masked strings but keeps raw new PII', () => {
  const strings = [
    'utterance',
    'Contact Bob Smith at Acme Corp.',
    'My name is Person 7e672843879a4b0b and I live at c445866d0ec9437b Example Street.',
    'history',
    'assistant',
    'email-abcd1234abcd1234@example.invalid',
  ];
  const result = compactContext({ strings, lane: 'input' }, 'skip-masked-history');
  expect(result.strings).toContain('Contact Bob Smith at Acme Corp.');
  expect(result.strings.some(text => text.includes('Person 7e67'))).toBe(false);
  expect(result.strings.some(text => text.includes('@example.invalid'))).toBe(false);
});

test('empty input is a clean no-op', () => {
  expect(compactContext({ strings: [], lane: 'input' }, 'content-only').strings).toEqual([]);
});
