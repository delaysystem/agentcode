import { expect, test } from 'bun:test';
import { scrollWindow } from '../tester.ts';

test('viewport follows the tail by default', () => {
  expect(scrollWindow(50, 20, 0)).toEqual({ start: 30, end: 50, offset: 0 });
  expect(scrollWindow(10, 20, 0)).toEqual({ start: 0, end: 10, offset: 0 });
  expect(scrollWindow(0, 20, 0)).toEqual({ start: 0, end: 0, offset: 0 });
});

test('viewport pages back and clamps at both ends', () => {
  expect(scrollWindow(50, 20, 20)).toEqual({ start: 10, end: 30, offset: 20 });
  expect(scrollWindow(50, 20, 30)).toEqual({ start: 0, end: 20, offset: 30 });
  expect(scrollWindow(50, 20, 999)).toEqual({ start: 0, end: 20, offset: 30 });
  expect(scrollWindow(50, 20, -5)).toEqual({ start: 30, end: 50, offset: 0 });
  expect(scrollWindow(20, 20, 7)).toEqual({ start: 0, end: 20, offset: 0 });
});
