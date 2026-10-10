import { expect, test } from 'bun:test';
import { GEMINI_3_5_FLASH_LITE_MODEL, GoogleProvider, liveProvider } from '../cli/providers.ts';

const gateway = { gateway() {} } as any;

test('Google reasoning defaults to Gemini 3.5 Flash-Lite', () => {
  expect(GEMINI_3_5_FLASH_LITE_MODEL).toBe('gemini-3.5-flash-lite');
  expect(new GoogleProvider('synthetic-key', undefined, gateway).model).toBe('gemini-3.5-flash-lite');
  expect(liveProvider({ provider: { kind: 'google' } }, { GOOGLE_API_KEY: 'synthetic-key', AI: gateway }).model).toBe('gemini-3.5-flash-lite');
});

test('Google reasoning honors an explicit policy model', () => {
  expect(liveProvider({ provider: { kind: 'google', model: 'synthetic-custom-model' } }, { GOOGLE_API_KEY: 'synthetic-key', AI: gateway }).model).toBe('synthetic-custom-model');
});
