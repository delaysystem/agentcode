import { expect, test } from 'bun:test';
import { IntegrationPipeline, integrationSettings } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

/** The trust worker RPC is stubbed at the binding boundary (not inside the
 * pipeline), so this exercises the real protect() -> compact -> span mapping
 * -> substitution path against a deterministic detector response. */
const trust = {
  detect: async (text: string) => {
    const spans: { text: string; type: string; start: number; end: number }[] = [];
    // Return a span for EVERY occurrence (a real detector does; indexOf would
    // only find the first and make duplicate-field tests meaningless).
    for (const [value, type] of [['Alice Johnson', 'PERSON'], ['Acme Corp', 'ORG'], ['1990-04-12', 'DOB']] as const) {
      let index = text.indexOf(value);
      while (index >= 0) {
        spans.push({ text: value, type, start: index, end: index + value.length });
        index = text.indexOf(value, index + value.length);
      }
    }
    return { spans, count: spans.length };
  },
  moderate: async () => ({ safe: true, action: 'allow' }),
};

const session = (): Session => ({
  id: 'compact-test', tenant: 'compact-tenant',
  integrations: integrationSettings({}),
} as Session);

test('compaction keeps PII substitution working across mapped offsets', async () => {
  const pipe = new IntegrationPipeline({ TRUST_LAYER: trust, TRUST_CONTEXT_COMPACT: 'skip-masked-history' } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60_000);
  const input = {
    utterance: 'My name is Alice Johnson and I work at Acme Corp, born 1990-04-12.',
    // Already-masked history should be dropped from the scan but preserved in output.
    history: ['My name is Person 51e26c8dd4264dca and I live at 9c06e003e7264617 Example Street.'],
    activeSubagent: 'greeting',
    facts: { message_counter: 3 },
  };
  const result = await pipe.protect(s, input, 'input');
  expect(result.utterance).toContain('Person ');
  expect(result.utterance).toContain('Organization ');
  expect(result.utterance).not.toContain('Alice Johnson');
  expect(result.utterance).not.toContain('Acme Corp');
  expect(result.utterance).not.toContain('1990-04-12');
  // Masked history is untouched (no chained substitute).
  expect(result.history[0]).toContain('Person 51e26c8dd4264dca');
});

test('compaction handles repeated fields without mis-mapping spans', async () => {
  const pipe = new IntegrationPipeline({ TRUST_LAYER: trust, TRUST_CONTEXT_COMPACT: 'skip-masked-history' } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60_000);
  const result = await pipe.protect(s, {
    utterance: 'Alice Johnson called today.',
    history: [
      'Please contact Alice Johnson at Acme Corp.',
      'My name is Person 51e26c8dd4264dca and I live at 9c06e003e7264617 Example Street.',
    ],
    activeSubagent: 'greeting',
  }, 'input');
  // Both Alice occurrences should be substituted; the masked one untouched.
  expect(result.utterance).not.toContain('Alice Johnson');
  expect(result.history[0]).not.toContain('Alice Johnson');
  expect(result.history[0]).toContain('Organization ');
  expect(result.history[1]).toContain('Person 51e26c8dd4264dca');
});

test('without compaction the same substitution works (baseline)', async () => {
  const pipe = new IntegrationPipeline({ TRUST_LAYER: trust } as any);
  const s = session();
  pipe.begin(s, Date.now() + 60_000);
  const result = await pipe.protect(s, {
    utterance: 'My name is Alice Johnson, born 1990-04-12.',
    activeSubagent: 'greeting',
  }, 'input');
  expect(result.utterance).not.toContain('Alice Johnson');
  expect(result.utterance).not.toContain('1990-04-12');
});
