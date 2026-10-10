import { expect, test } from 'bun:test';
import { modelRetryDelayMs } from '../cli/runtime.ts';

test('all model failures receive two bounded retries', () => {
  const codes = [
    'GOOGLE_HTTP_400', 'GOOGLE_HTTP_400_SCHEMA_REJECTED', 'GOOGLE_HTTP_401', 'GOOGLE_HTTP_403', 'GOOGLE_HTTP_404',
    'GOOGLE_HTTP_500', 'GOOGLE_HTTP_502', 'GOOGLE_HTTP_503', 'GOOGLE_HTTP_504', 'GOOGLE_HTTP_503_LOCATION_RESTRICTED',
    'GOOGLE_TIMEOUT', 'GOOGLE_GATEWAY_NETWORK_ERROR', 'REASONING_SCHEMA_INVALID', 'REASONING_JSON_INVALID',
    'WORKERS_AI_HTTP_503', 'PROVIDER_TIMEOUT', 'PROVIDER_RATE_LIMIT', 'UNKNOWN_PROVIDER_FAILURE',
  ];
  for (const code of codes) {
    expect(modelRetryDelayMs(code, 0)).not.toBeNull();
    expect(modelRetryDelayMs(code, 1)).not.toBeNull();
    expect(modelRetryDelayMs(code, 2)).toBeNull();
  }
});

test('400 and reasoning failures retry quickly, while rate limits use a longer backoff', () => {
  expect(modelRetryDelayMs('GOOGLE_HTTP_400', 0)).toBe(250);
  expect(modelRetryDelayMs('GOOGLE_HTTP_400', 1)).toBe(1000);
  expect(modelRetryDelayMs('REASONING_SCHEMA_INVALID', 0)).toBe(250);
  expect(modelRetryDelayMs('GOOGLE_HTTP_503', 0)).toBe(500);
  expect(modelRetryDelayMs('GOOGLE_HTTP_503', 1)).toBe(1500);
  expect(modelRetryDelayMs('GOOGLE_HTTP_429', 0)).toBe(2000);
  expect(modelRetryDelayMs('GOOGLE_HTTP_429', 1)).toBe(5000);
});
