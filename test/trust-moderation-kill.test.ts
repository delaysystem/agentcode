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
