import { expect, test } from 'bun:test';
import { IntegrationPipeline, integrationSettings } from '../cli/integrations.ts';
import type { Session } from '../cli/store.ts';

// Reproduction: an input-minted synthetic ("Person <hex>") echoed by the
// model must restore to the original. Observed live: a bulk-turn reply
// reached the user as "(membership number Person 816d89a0fe634c4a)".
const session = (patch: Record<string, unknown> = {}): Session =>
  ({ id: 'strand-test', tenant: 'strand-tenant', integrations: integrationSettings(patch) }) as Session;
const begin = (pipe: IntegrationPipeline, s: Session) => pipe.begin(s, Date.now() + 60000);

function scripted(spansFor: (chunk: string) => Array<{ text: string; type: string; start: number; end: number }>) {
  return {
    TRUST_LAYER: {
      async detect(chunk: string) {
        return { spans: spansFor(chunk), count: spansFor(chunk).length };
      },
      async moderate() {
        return { safe: true, action: 'allow' };
      },
    },
  };
}

async function mintPerson(s: Session): Promise<{ pipe: IntegrationPipeline; synthetic: string }> {
  const trust = scripted((chunk) => {
    const at = chunk.indexOf('Andy Young');
    return at === -1 ? [] : [{ text: 'Andy Young', type: 'PERSON', start: at, end: at + 10 }];
  });
  const pipe = new IntegrationPipeline({ ...trust, AI: { async run() { return { response: '[]' }; } } } as any);
  begin(pipe, s);
  const guarded: any = await pipe.protect(s, { contact: 'Andy Young' }, 'input');
  const synthetic: string = guarded.contact;
  expect(synthetic).toMatch(/^Person [0-9a-f]{16}$/);
  return { pipe, synthetic };
}

test('exact synthetic echo restores to the original (control)', async () => {
  const s = session({ trustFastNer: false });
  const { pipe, synthetic } = await mintPerson(s);
  const reply = `(membership number ${synthetic})`;
  const trust2 = scripted(() => []);
  const pipe2 = new IntegrationPipeline({ ...trust2, AI: { async run() { return { response: '[]' }; } } } as any);
  begin(pipe2, s);
  void pipe;
  const guarded: any = await pipe2.protect(s, { reply }, 'output');
  const restored: any = pipe2.restore(s, guarded);
  expect(restored.reply).toBe('(membership number Andy Young)');
});

test('bare substitute fragment (model-stripped prefix) restores to the original', async () => {
  // Observed live (prod 2026-11-05): model receives "Person <hex>" but
  // emits the bare hex into ID-shaped args (customerMembershipNumber);
  // restore() matched only the full synthetic, so grounding rejected the
  // arg as ACTION_ARGUMENT_UNGROUNDED and the turn failed.
  const s = session({ trustFastNer: false });
  const { pipe, synthetic } = await mintPerson(s);
  const bareId = synthetic.replace(/^Person /, '');
  expect(bareId).toMatch(/^[0-9a-f]{16}$/);
  const restored: any = pipe.restore(s, { customerMembershipNumber: bareId });
  expect(restored.customerMembershipNumber).toBe('Andy Young');
});

test('partial-overlap NER span must not chain a substitute over a synthetic', async () => {
  const s = session({ trustFastNer: false });
  const { synthetic } = await mintPerson(s);
  const reply = `(membership number ${synthetic})`;
  // NER flags a span starting before the synthetic and ending inside it
  // ("ber Person 816d89a0fe63"): contained-in neither direction, so both
  // current guards miss it and a chained substitute is minted.
  const trust2 = scripted((chunk) => {
    const idx = chunk.indexOf(synthetic);
    if (idx === -1) return [];
    const start = idx - 4;
    const end = idx + 10;
    return [{ text: chunk.slice(start, end), type: 'PERSON', start, end }];
  });
  const pipe2 = new IntegrationPipeline({ ...trust2, AI: { async run() { return { response: '[]' }; } } } as any);
  begin(pipe2, s);
  const before = (s.piiMap ?? []).length;
  const guarded: any = await pipe2.protect(s, { reply }, 'output');
  expect((s.piiMap ?? []).length).toBe(before);
  const restored: any = pipe2.restore(s, guarded);
  expect(restored.reply).not.toContain(synthetic);
  expect(restored.reply).toBe('(membership number Andy Young)');
});
