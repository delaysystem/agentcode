import { expect, test } from 'bun:test';
import { maxToolRounds } from '../cli/runtime.ts';

test('maxToolRounds defaults to 3 dispatch rounds', () => {
  expect(maxToolRounds(undefined)).toBe(3);
  expect(maxToolRounds({})).toBe(3);
  expect(maxToolRounds({ budgets: {} })).toBe(3);
  expect(maxToolRounds({ budgets: { maxToolRounds: '3' } })).toBe(3);
});

test('maxToolRounds lets policy lower but never raise past 3', () => {
  expect(maxToolRounds({ budgets: { maxToolRounds: 1 } })).toBe(1);
  expect(maxToolRounds({ budgets: { maxToolRounds: 2 } })).toBe(2);
  expect(maxToolRounds({ budgets: { maxToolRounds: 3 } })).toBe(3);
  expect(maxToolRounds({ budgets: { maxToolRounds: 12 } })).toBe(3);
});
