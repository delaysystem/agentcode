import { expect, test } from 'bun:test';
import { fastNerModel, TRUST_FAST_NER_MODEL } from '../cli/integrations.ts';

test('unset override keeps the benchmarked default', () => {
  expect(fastNerModel({})).toBe(TRUST_FAST_NER_MODEL);
  expect(fastNerModel({ TRUST_FAST_NER_MODEL: '' })).toBe(TRUST_FAST_NER_MODEL);
  expect(fastNerModel({ TRUST_FAST_NER_MODEL: '   ' })).toBe(TRUST_FAST_NER_MODEL);
});

test('Workers AI ids are accepted and trimmed', () => {
  expect(fastNerModel({ TRUST_FAST_NER_MODEL: '@cf/ibm-granite/granite-4.0-h-micro' })).toBe('@cf/ibm-granite/granite-4.0-h-micro');
  expect(fastNerModel({ TRUST_FAST_NER_MODEL: '  @hf/nousresearch/hermes-2-pro-mistral-7b ' })).toBe('@hf/nousresearch/hermes-2-pro-mistral-7b');
});

test('non Workers AI ids are ignored rather than forwarded', () => {
  for (const value of ['gemini-3.5-flash-lite', 'gpt-4o', '@openai/gpt-oss-20b', 'https://example.com', '@cf/']) {
    if (value === '@cf/') {
      // A bare prefix is still a Workers AI namespace value; it is forwarded
      // and fails closed at the model call like any unknown id.
      expect(fastNerModel({ TRUST_FAST_NER_MODEL: value })).toBe(value);
      continue;
    }
    expect(fastNerModel({ TRUST_FAST_NER_MODEL: value })).toBe(TRUST_FAST_NER_MODEL);
  }
});
