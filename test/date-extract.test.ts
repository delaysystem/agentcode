import { expect, test } from 'bun:test';
import { extractDates } from '../cli/date-extract.ts';

const clock = { localDate: '2026-11-17', relativeDates: { today: '2026-11-17', tomorrow: '2026-11-18', yesterday: '2026-11-16' } } as any;

test('relative words resolve against the clock', () => {
  expect(extractDates('weather for tomorrow', clock)).toEqual([
    { expression: 'tomorrow', isoDate: '2026-11-18', tense: 'future' },
  ]);
  expect(extractDates('weather for today', clock)).toEqual([
    { expression: 'today', isoDate: '2026-11-17', tense: 'today' },
  ]);
  expect(extractDates('what happened yesterday', clock)).toEqual([
    { expression: 'yesterday', isoDate: '2026-11-16', tense: 'past' },
  ]);
});

test('explicit dates with year', () => {
  expect(extractDates('weather for December 9, 2026', clock)).toEqual([
    { expression: 'December 9, 2026', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('weather for 9 of December 2026', clock)).toEqual([
    { expression: '9 of December 2026', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('weather for 9th december 2026', clock)).toEqual([
    { expression: '9th december 2026', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('weather Dec 9 2026', clock)).toEqual([
    { expression: 'Dec 9 2026', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('on 2026-12-09', clock)).toEqual([
    { expression: '2026-12-09', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('on 2026/12/09', clock)).toEqual([
    { expression: '2026/12/09', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('2026 Nov 9', clock)).toEqual([
    { expression: '2026 Nov 9', isoDate: '2026-11-09', tense: 'past' },
  ]);
});

test('unambiguous bare numerics resolve, ambiguous stay out', () => {
  expect(extractDates('on 25/11/2026', clock)).toEqual([
    { expression: '25/11/2026', isoDate: '2026-11-25', tense: 'future' },
  ]);
  expect(extractDates('on 11/25/2026', clock)).toEqual([
    { expression: '11/25/2026', isoDate: '2026-11-25', tense: 'future' },
  ]);
  expect(extractDates('on 01/11/2026', clock)).toEqual([]);
});

test('year-less resolves to the clock year (Apex forces current year too)', () => {
  expect(extractDates('weather for 9 of december', clock)).toEqual([
    { expression: '9 of december', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('Check the weather for December 9', clock)).toEqual([
    { expression: 'December 9', isoDate: '2026-12-09', tense: 'future' },
  ]);
  expect(extractDates('weather for 9 of november', clock)).toEqual([
    { expression: '9 of november', isoDate: '2026-11-09', tense: 'past' },
  ]);
});

test('tense boundaries', () => {
  expect(extractDates('for 2026-11-17', clock)).toEqual([
    { expression: '2026-11-17', isoDate: '2026-11-17', tense: 'today' },
  ]);
  expect(extractDates('for November 17 2026', clock)).toEqual([
    { expression: 'November 17 2026', isoDate: '2026-11-17', tense: 'today' },
  ]);
  expect(extractDates('for 2026-11-16', clock)).toEqual([
    { expression: '2026-11-16', isoDate: '2026-11-16', tense: 'past' },
  ]);
  expect(extractDates('for 2026-11-18', clock)).toEqual([
    { expression: '2026-11-18', isoDate: '2026-11-18', tense: 'future' },
  ]);
});

test('multiple dates all extract, repeats dedupe', () => {
  expect(extractDates('Dec 9 and Dec 10', clock)).toEqual([
    { expression: 'Dec 9', isoDate: '2026-12-09', tense: 'future' },
    { expression: 'Dec 10', isoDate: '2026-12-10', tense: 'future' },
  ]);
  expect(extractDates('Dec 9 then December 9', clock)).toEqual([
    { expression: 'Dec 9', isoDate: '2026-12-09', tense: 'future' },
  ]);
});

test('invalid and dateless text extract nothing', () => {
  expect(extractDates('hello there', clock)).toEqual([]);
  expect(extractDates('Feb 30 2026', clock)).toEqual([]);
  expect(extractDates('32 Nov 2026', clock)).toEqual([]);
  expect(extractDates('2026-13-01', clock)).toEqual([]);
  expect(extractDates('2026-02-30', clock)).toEqual([]);
  expect(extractDates('call 912 on december', clock)).toEqual([]);
  expect(extractDates('issue 9 credits', clock)).toEqual([]);
});

test('ordinals, case, and separators', () => {
  expect(extractDates('1st January 2027', clock)[0].isoDate).toBe('2027-01-01');
  expect(extractDates('2nd Feb 2027', clock)[0].isoDate).toBe('2027-02-02');
  expect(extractDates('3rd march 2027', clock)[0].isoDate).toBe('2027-03-03');
  expect(extractDates('23rd of April, 2027', clock)[0].isoDate).toBe('2027-04-23');
  expect(extractDates('DECEMBER 25 2026', clock)[0].isoDate).toBe('2026-12-25');
  expect(extractDates('Sept 5, 2026', clock)[0].isoDate).toBe('2026-09-05');
  expect(extractDates('1/nov/2026', clock)[0].isoDate).toBe('2026-11-01');
  expect(extractDates('1-Nov-2026', clock)[0].isoDate).toBe('2026-11-01');
});

test('extraction caps at eight dates', () => {
  const text = Array.from({ length: 12 }, (_, i) => `Dec ${i + 1} 2026`).join(', ');
  const found = extractDates(text, clock);
  expect(found.length).toBe(8);
  expect(found[0].isoDate).toBe('2026-12-01');
});

test('leap day validates against the resolved year', () => {
  expect(extractDates('Feb 29 2024', clock)).toEqual([
    { expression: 'Feb 29 2024', isoDate: '2024-02-29', tense: 'past' },
  ]);
  expect(extractDates('Feb 29 2026', clock)).toEqual([]);
});
