import { expect, test } from 'bun:test';
import { modelRetryDelayMs } from '../cli/runtime.ts';

test('plain Google 5xx survives sustained outage windows (5s then 15s)', () => {
  for (const code of ['GOOGLE_HTTP_500', 'GOOGLE_HTTP_502', 'GOOGLE_HTTP_503', 'GOOGLE_HTTP_504']) {
    expect(modelRetryDelayMs(code, 0)).toBe(5000);
    expect(modelRetryDelayMs(code, 1)).toBe(15000);
    expect(modelRetryDelayMs(code, 2)).toBeNull();
  }
});

test('rate limits, auth failures and categorized errors fail fast', () => {
  for (const code of ['PROVIDER_RATE_LIMIT', 'GOOGLE_HTTP_401', 'GOOGLE_HTTP_403', 'GOOGLE_HTTP_404', 'GOOGLE_HTTP_429', 'GOOGLE_HTTP_429_KEY_RESTRICTED']) {
    expect(modelRetryDelayMs(code, 0)).toBeNull();
    expect(modelRetryDelayMs(code, 1)).toBeNull();
  }
});

test('other failures keep exactly one immediate retry', () => {
  // Pre-existing behavior, locked: timeouts, unclassified errors and
  // categorized 5xx retry once immediately, then throw.
  for (const code of ['PROVIDER_TIMEOUT', 'GOOGLE_TIMEOUT', 'GOOGLE_GATEWAY_NETWORK_ERROR', 'GOOGLE_HTTP_503_LOCATION_RESTRICTED', 'REASONING_SCHEMA_INVALID', 'WORKERS_AI_HTTP_503']) {
    expect(modelRetryDelayMs(code, 0)).toBe(0);
    expect(modelRetryDelayMs(code, 1)).toBeNull();
    expect(modelRetryDelayMs(code, 2)).toBeNull();
  }
});
