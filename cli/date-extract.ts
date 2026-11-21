import type { TurnClock } from './time-context.ts';

export interface ResolvedDate { expression: string; isoDate: string; tense: 'past' | 'today' | 'future' }

const MONTHS: Record<string, number> = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12, jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
// Longest-first so "sept" and full names win over short prefixes before \b.
const MONTH_PATTERN = 'january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec';
const MAX_DATES = 8;

const daysInMonth = (year: number, month: number) => [31, (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
const isoDate = (year: number, month: number, day: number) =>
  month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month)
    ? year + '-' + String(month).padStart(2, '0') + '-' + String(day).padStart(2, '0')
    : null;

// Deterministic date extraction: the model must never parse or compare dates
// itself (observed: Nemotron reads "December 9, 2026" as past relative to
// "November 17, 2026"). Every unambiguous date mention resolves here against
// the turn clock; the model receives exact ISO spellings plus tense and uses
// them verbatim. Advisory evidence only: ambiguous spellings (01/11/2026),
// invalid calendar dates, weekdays and durations stay out, and the model
// falls back to unaided reasoning for those.
export function extractDates(text: string, clock: Pick<TurnClock, 'localDate' | 'relativeDates'>): ResolvedDate[] {
  if (typeof text !== 'string' || !text) return [];
  const clockYear = Number(clock.localDate.slice(0, 4));
  if (!Number.isInteger(clockYear)) return [];
  const found: { start: number; end: number; iso: string }[] = [];
  const scan = (pattern: RegExp, build: (m: RegExpMatchArray) => string | null) => {
    for (const m of text.matchAll(pattern)) {
      const iso = build(m);
      if (iso && m.index !== undefined) found.push({ start: m.index, end: m.index + m[0].length, iso });
    }
  };
  scan(/\b(today|tomorrow|yesterday)\b/gi, m => clock.relativeDates[m[1].toLowerCase() as keyof TurnClock['relativeDates']] ?? null);
  scan(/\b(\d{4})-(\d{1,2})-(\d{1,2})\b/g, m => isoDate(Number(m[1]), Number(m[2]), Number(m[3])));
  scan(/\b(\d{4})\/(\d{1,2})\/(\d{1,2})\b/g, m => isoDate(Number(m[1]), Number(m[2]), Number(m[3])));
  scan(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?[\\s\\/.\\-]+(?:of[\\s\\/.\\-]+)?(${MONTH_PATTERN})\\.?(?:[\\s\\/.,-]+(\\d{4}))?`, 'gi'),
    m => { const month = MONTHS[m[2].toLowerCase()]; return month ? isoDate(Number(m[3] ?? clockYear), month, Number(m[1])) : null; });
  scan(new RegExp(`\\b(${MONTH_PATTERN})\\.?(?:[\\s\\/.,-]+of[\\s\\/.,-]+|[\\s]+)(\\d{1,2})(?:st|nd|rd|th)?\\b(?:[\\s,]+(\\d{4}))?`, 'gi'),
    m => { const month = MONTHS[m[1].toLowerCase()]; return month ? isoDate(Number(m[3] ?? clockYear), month, Number(m[2])) : null; });
  scan(new RegExp(`\\b(\\d{4})[\\s]+(${MONTH_PATTERN})\\.?(?:[\\s\\/.,-]+of[\\s\\/.,-]+|[\\s\\/.,-]+)(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi'),
    m => { const month = MONTHS[m[2].toLowerCase()]; return month ? isoDate(Number(m[1]), month, Number(m[3])) : null; });
  // Bare numerics resolve only when one order is impossible; 01/11 stays out.
  scan(/\b(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})\b/g, m => {
    const a = Number(m[1]), b = Number(m[2]), year = Number(m[3]);
    if (a > 12 && b <= 12) return isoDate(year, b, a);
    if (a <= 12 && b > 12) return isoDate(year, a, b);
    return null;
  });
  // Overlaps keep the longest match at each position ("December 9, 2026" is
  // one date, not month-first plus a stray year).
  found.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  const accepted: { start: number; end: number; iso: string }[] = [];
  for (const item of found) {
    if (accepted.length && item.start < accepted[accepted.length - 1].end) continue;
    accepted.push(item);
  }
  const seen = new Set<string>(), out: ResolvedDate[] = [];
  for (const item of accepted) {
    if (seen.has(item.iso)) continue;
    seen.add(item.iso);
    out.push({
      expression: text.slice(item.start, item.end).trim(),
      isoDate: item.iso,
      tense: item.iso < clock.localDate ? 'past' : item.iso > clock.localDate ? 'future' : 'today',
    });
    if (out.length >= MAX_DATES) break;
  }
  return out;
}
