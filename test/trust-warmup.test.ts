import { expect, test } from 'bun:test';
import { legacyIntegrations, trustWarmupAllowed, warmTrustPath } from '../cli/integrations.ts';

const allOff = { ...legacyIntegrations, inputPii: false, inputToxicity: false, outputPii: false, outputToxicity: false };
const someOn = { ...legacyIntegrations, inputPii: true, inputToxicity: false, outputPii: false, outputToxicity: false };
const studio = () => ({
  calls: [] as string[],
  TRUST_LAYER: {
    async detect(this: any) { return { spans: [], count: 0 }; },
    async moderate(this: any) { return { safe: true, action: 'allow' }; },
  },
});

test('warmup gate requires a trust lane, a binding, and no kill switch', () => {
  expect(trustWarmupAllowed({} as any, someOn)).toBe(false);
  expect(trustWarmupAllowed({ TRUST_LAYER: {} } as any, allOff)).toBe(false);
  expect(trustWarmupAllowed({ TRUST_LAYER: {} } as any, someOn)).toBe(true);
  expect(trustWarmupAllowed({ AI: {} } as any, someOn)).toBe(true);
  for (const kill of ['0', 'off', 'false', 'no', 'OFF']) {
    expect(trustWarmupAllowed({ TRUST_LAYER: {}, TRUST_WARMUP: kill } as any, someOn)).toBe(false);
  }
  expect(trustWarmupAllowed({ TRUST_LAYER: {}, TRUST_WARMUP: '1' } as any, someOn)).toBe(true);
});

test('warmup exercises detect + moderate through a scratch session', async () => {
  const seen: string[] = [];
  const env = {
    TRUST_LAYER: {
      async detect() { seen.push('detect'); return { spans: [], count: 0 }; },
      async moderate() { seen.push('moderate'); return { safe: true, action: 'allow' }; },
    },
  } as any;
  await expect(warmTrustPath(env)).resolves.toBeNull();
  expect(seen).toContain('detect');
  expect(seen).toContain('moderate');
  void studio;
});

test('warmup never throws, even when every binding explodes', async () => {
  const env = {
    TRUST_LAYER: {
      async detect(): Promise<never> { throw new Error('TRUST_DOWN'); },
      async moderate(): Promise<never> { throw new Error('TRUST_DOWN'); },
    },
  } as any;
  await expect(warmTrustPath(env)).resolves.toBeNull();
});
