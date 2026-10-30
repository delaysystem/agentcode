import { expect, test } from 'bun:test';
import { IntegrationPipeline } from '../cli/integrations.ts';
import { defaultIntegrations } from '../cli/integration-settings.ts';

// TRUST_MODERATION kill switch: 'off' skips toxicity verdicts without
// touching the trust binding; unset keeps fail-closed behavior.
const session = { integrations: { ...defaultIntegrations } } as any;

test('TRUST_MODERATION=off resolves without a trust binding', async () => {
  const pipe = new IntegrationPipeline({ TRUST_MODERATION: 'off' } as any);
  await pipe.moderate(session, 'anything at all', 'input');
  await pipe.moderate(session, 'anything at all', 'output');
});

test('unset TRUST_MODERATION still requires the trust binding', async () => {
  const pipe = new IntegrationPipeline({} as any);
  await expect(pipe.moderate(session, 'anything at all', 'input'))
    .rejects.toThrow('TRUST_LAYER_BINDING_REQUIRED');
});

test('LAYA_HANDOFF=off resolves false without a LAYA binding', async () => {
  const pipe = new IntegrationPipeline({ LAYA_HANDOFF: 'off' } as any);
  await expect(pipe.handoff(session, 'anything at all')).resolves.toBe(false);
});

test('unset LAYA_HANDOFF still requires the LAYA binding', async () => {
  const pipe = new IntegrationPipeline({} as any);
  const layaSession = { integrations: { ...defaultIntegrations, laya: true } } as any;
  await expect(pipe.handoff(layaSession, 'anything at all'))
    .rejects.toThrow('LAYA_BINDING_REQUIRED');
});

test('TRUST_PII=off returns values untouched without a trust binding', async () => {
  const pipe = new IntegrationPipeline({ TRUST_PII: 'off' } as any);
  const value = { userMessage: 'call me at 555-0100' };
  await expect(pipe.protect(session, value, 'input')).resolves.toBe(value);
  await expect(pipe.protect(session, value, 'output')).resolves.toBe(value);
});

test('unset TRUST_PII still requires the trust binding', async () => {
  const pipe = new IntegrationPipeline({} as any);
  await expect(pipe.protect(session, { userMessage: 'hi' }, 'input'))
    .rejects.toThrow('TRUST_LAYER_BINDING_REQUIRED');
});
