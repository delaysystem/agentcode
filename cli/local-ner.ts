/**
 * Fast, dependency-free semantic NER for the in-Worker trust path.
 *
 * Scope: PERSON / ORG / ADDRESS anchors that the existing Llama NER prompt
 * (cli/integrations.ts:178-193) extracts. Structured identifiers (EMAIL,
 * PHONE, IP, CARD, SSN) and street addresses / birthdates remain with the
 * deterministic trust layers, which already run concurrently.
 *
 * Safety contract: the recognizer fails closed whenever the local net cannot
 * anchor a candidate (unknown single token, lowercase name cue, oversize
 * chunk). The caller then runs the Workers AI model, so a miss degrades to the
 * existing recall instead of an unprotected payload. Shadow mode compares
 * both paths against real traffic without logging text.
 */

import {
  LOCAL_NER_CITIES,
  LOCAL_NER_LOWERCASE_CUES,
  LOCAL_NER_MAX_CANDIDATE_TOKENS,
  LOCAL_NER_FIRST_NAMES,
  LOCAL_NER_LOWERCASE_AMBIGUOUS,
  LOCAL_NER_LOWERCASE_CUE_CAPTURE,
  LOCAL_NER_LOWERCASE_SEQUENCE,
  LOCAL_NER_MAX_CHARS,
  LOCAL_NER_MIN_NAME_TOKENS,
  LOCAL_NER_NON_ENTITY_WORDS,
  LOCAL_NER_ORG_NAMES,
  LOCAL_NER_ORG_SUFFIXES,
  LOCAL_NER_SEGMENT_CONTEXT_CHARS,
  LOCAL_NER_SEGMENT_MAX_RATIO,
  LOCAL_NER_SHADOW_LOG_SAMPLE,
  LOCAL_NER_TITLE_PREFIXES,
  LOCAL_NER_UPPERCASE,
} from './local-ner-config.ts';
import { matchTenantNames, type TenantNameSets } from './tenant-name-gazetteer.ts';

export interface LocalNerSpan {
  text: string;
  type: string;
  start: number;
  end: number;
  /** Softmax confidence of the weakest token; ONNX path only. */
  confidence?: number;
}

export interface LocalNerResult {
  spans: LocalNerSpan[];
  /** True when the caller must run the Workers AI model for this chunk. */
  uncertain: boolean;
}

/** Count-only comparison of the local and model span sets. No text is logged. */
export interface NerShadowComparison {
  localCount: number;
  modelCount: number;
  missingFromLocal: number;
  extraInLocal: number;
  typeMismatch: number;
}

/** Unicode-aware capitalized sequences. Lookarounds (not \b) are used so a
 * token ending in a non-ASCII letter still gets a boundary. */
const CAPITALIZED_SEQUENCE = /(?<![\p{L}\p{N}])[\p{Lu}][\p{L}\p{M}'’\-]*(?:[ \t]+[\p{Lu}][\p{L}\p{M}'’\-]*)*(?![\p{L}\p{N}])/gu;

/** Labeled birthdates, including the copula form ("date of birth is …") that
 * the existing fastDobNet net does not cover (cli/integrations.ts:198). */
const LABELED_DOB = /\b(?:date\s+of\s+birth|birthdate|birthday|dob|born)\b[\s:]+(?:is|on|at)?[\s:]*(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}\s+[A-Za-z]+\s+\d{4}|[A-Za-z]+\s+\d{1,2},\s*\d{4})/gi;

/** Prepositions after which a single capitalized token is a place, not an
 * arbitrary proper noun. Keeps single-token masking conservative. */
const LOCATION_PREPOSITION = /\b(?:in|at|from|near|to|of)\s+$/i;

/** Diacritic marks removed for gazetteer lookups only (María -> maria). */
const DIACRITICS = /\p{M}/gu;
const TRIM_PUNCTUATION = /[.’']/g;
const lookup = (token: string): string => token.toLowerCase().normalize('NFD').replace(DIACRITICS, '').replace(TRIM_PUNCTUATION, '');

const isCovered = (start: number, end: number, spans: readonly { start: number; end: number }[]): boolean =>
  spans.some(span => span.start < end && span.end > start);

/** Trim trailing function words from a lowercase candidate so "john smith
 * called" becomes "john smith" rather than masking the verb too. */
/** Strip leading function words from a lowercase run and report the character
 * offset consumed, so "please contact john" never becomes a PERSON span. */
const trimLeadingStopwords = (tokens: string[]): { tokens: string[]; skipped: number } => {
  let count = 0;
  while (count < tokens.length - 1 &&
    (LOCAL_NER_NON_ENTITY_WORDS.has(lookup(tokens[count])) || LOCAL_NER_LOWERCASE_AMBIGUOUS.has(lookup(tokens[count])))) count++;
  const skipped = tokens.slice(0, count).reduce((total, token) => total + token.length, 0) + count;
  return { tokens: tokens.slice(count), skipped };
};

const trimTrailingStopwords = (tokens: string[]): string[] => {
  const out = [...tokens];
  while (out.length > 1 && (LOCAL_NER_NON_ENTITY_WORDS.has(lookup(out[out.length - 1])) ||
    LOCAL_NER_LOWERCASE_AMBIGUOUS.has(lookup(out[out.length - 1])))) out.pop();
  return out;
};

/**
 * Lowercase name candidates. These are ADDITIVE: the caller still runs the
 * model for such chunks, so this layer can only add recall, never replace it.
 * Two anchors: an ambiguity-filtered given-name dictionary (option 4) and a
 * strict cue-capture pattern (option 3).
 */
export function lowercaseNameSpans(text: string): LocalNerSpan[] {
  const spans: LocalNerSpan[] = [];
  const push = (start: number, name: string) => {
    if (!name.length || isCovered(start, start + name.length, spans)) return;
    spans.push({ text: name, type: 'PERSON', start, end: start + name.length });
  };

  LOCAL_NER_LOWERCASE_SEQUENCE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = LOCAL_NER_LOWERCASE_SEQUENCE.exec(text)) !== null) {
    const leading = trimLeadingStopwords(match[0].split(/[ \t]+/));
    const words = trimTrailingStopwords(leading.tokens);
    const lower = words.map(lookup);
    if (lower.length < LOCAL_NER_MIN_NAME_TOKENS || lower.some(word => LOCAL_NER_LOWERCASE_AMBIGUOUS.has(word))) continue;
    if (!lower.some(word => LOCAL_NER_FIRST_NAMES.has(word))) continue;
    push(match.index + leading.skipped, words.join(' '));
  }

  LOCAL_NER_LOWERCASE_CUE_CAPTURE.lastIndex = 0;
  while ((match = LOCAL_NER_LOWERCASE_CUE_CAPTURE.exec(text)) !== null) {
    const start = match.index + match[0].indexOf(match[1]);
    const words = trimTrailingStopwords(match[1].split(/[ \t]+/));
    const lower = words.map(lookup);
    if (lower.length < LOCAL_NER_MIN_NAME_TOKENS || lower.some(word => LOCAL_NER_LOWERCASE_AMBIGUOUS.has(word))) continue;
    if (lower.some(word => LOCAL_NER_NON_ENTITY_WORDS.has(word))) continue;
    push(start, words.join(' '));
  }
  return spans;
}

/** High-confidence classification that keeps the whole matched sequence. */
const anchoredType = (tokens: readonly string[], lower: readonly string[], before: string): string | null => {
  if (tokens.length >= LOCAL_NER_MIN_NAME_TOKENS && tokens.length <= LOCAL_NER_MAX_CANDIDATE_TOKENS) {
    if (LOCAL_NER_ORG_SUFFIXES.has(lower[lower.length - 1])) return 'ORG';
    if (LOCAL_NER_CITIES.has(lower.join(''))) return 'ADDRESS';
    if (LOCATION_PREPOSITION.test(before)) return 'ADDRESS';
    return null;
  }
  if (tokens.length === 1) {
    if (LOCAL_NER_ORG_NAMES.has(lower[0])) return 'ORG';
    if (LOCAL_NER_CITIES.has(lower[0])) return 'ADDRESS';
    if (LOCATION_PREPOSITION.test(before)) return 'ADDRESS';
  }
  return null;
};

/**
 * Recognize anchored entities in `text`.
 *
 * @param text chunk to scan (already scoped by the caller's envelope filter)
 * @param deterministicSpans spans from the trust worker / local regex nets;
 *   capitalized candidates overlapping them are ignored so a street name
 *   already masked by `fastStreetNet` does not force an LLM backfill.
 */
export function localSemanticNer(
  text: string,
  deterministicSpans: readonly { start: number; end: number }[] = [],
  gazetteer?: TenantNameSets | null,
): LocalNerResult {
  if (!text.length) return { spans: [], uncertain: false };
  // Oversize input is the caller's chunker's job; refuse rather than
  // half-scan (the caller then uses the LLM path for the whole chunk).
  if (text.length > LOCAL_NER_MAX_CHARS) return { spans: [], uncertain: true };
  // No uppercase anywhere means there is no casing signal for proper nouns;
  // such chunks still go to the model. The lowercase layer below is additive
  // (it can only add spans), so it never reduces that fail-closed guarantee.
  const hasUppercase = LOCAL_NER_UPPERCASE.test(text);

  const spans: LocalNerSpan[] = [];
  let uncertain = false;
  let sawCapitalized = false;

  LABELED_DOB.lastIndex = 0;
  let dob: RegExpExecArray | null;
  while ((dob = LABELED_DOB.exec(text)) !== null) {
    const value = dob[1];
    const start = dob.index + dob[0].lastIndexOf(value);
    const end = start + value.length;
    if (!isCovered(start, end, deterministicSpans)) {
      spans.push({ text: value, type: 'DOB', start, end });
    }
  }

  CAPITALIZED_SEQUENCE.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CAPITALIZED_SEQUENCE.exec(text)) !== null) {
    sawCapitalized = true;
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (isCovered(start, end, deterministicSpans)) continue;

    // Keep separators so stripped prefixes can be translated into an exact
    // offset for the remaining name (no reconstruction of user text).
    const parts = raw.split(/([ \t]+)/);
    const before = text.slice(Math.max(0, start - 16), start);
    const allWords = parts.filter((_, index) => index % 2 === 0);
    const allLower = allWords.map(lookup);

    const whole = anchoredType(allWords, allLower, before);
    if (whole) {
      spans.push({ text: raw, type: whole, start, end });
      continue;
    }

    let pos = 0;
    // Honorifics and function words at the front are prefixes, not name parts.
    while (pos < parts.length && parts.length - pos > 1 &&
      (LOCAL_NER_NON_ENTITY_WORDS.has(lookup(parts[pos])) || LOCAL_NER_TITLE_PREFIXES.has(lookup(parts[pos])))) {
      pos += 2;
    }
    const rest = parts.slice(pos);
    if (!rest.length) continue;
    const words = rest.filter((_, index) => index % 2 === 0);
    const lower = words.map(lookup);
    // Closed-class words and sentence starters are never entities.
    if (lower.every(word => LOCAL_NER_NON_ENTITY_WORDS.has(word))) continue;
    // A lone honorific ("Dr.") belongs to the following match, not this one.
    if (words.length === 1 && LOCAL_NER_TITLE_PREFIXES.has(lower[0])) continue;
    if (words.length > LOCAL_NER_MAX_CANDIDATE_TOKENS) {
      uncertain = true;
      continue;
    }

    const type = anchoredType(words, lower, before) ?? (words.length >= LOCAL_NER_MIN_NAME_TOKENS ? 'PERSON' : null);
    if (type) {
      const textStart = start + parts.slice(0, pos).join('').length;
      const name = rest.join('');
      spans.push({ text: name, type, start: textStart, end: textStart + name.length });
    } else {
      // Unknown single capitalized candidate: fail closed to the model.
      uncertain = true;
    }
  }

  // Lowercase PII is invisible to the capitalization net. If the chunk looks
  // like it introduces a person but contains no capitalized candidate at all,
  // the model must run rather than silently passing the name through.
  if (!sawCapitalized && LOCAL_NER_LOWERCASE_CUES.test(text)) uncertain = true;
  if (!hasUppercase) uncertain = true;

  // Additive lowercase candidates (dictionary + strict cue capture). They are
  // never the sole decision for a chunk - the model still runs when uncertain.
  for (const span of lowercaseNameSpans(text)) {
    if (!isCovered(span.start, span.end, spans)) spans.push(span);
  }
  // Tenant-grounded pairs are exact facts from the active org; they need no
  // cue or dictionary anchor and can be matched in any casing.
  if (gazetteer) {
    for (const span of matchTenantNames(text, gazetteer)) {
      if (!isCovered(span.start, span.end, spans)) spans.push(span);
    }
  }

  return { spans, uncertain };
}

export interface NerWindow { text: string; start: number }

/** Build reduced LLM input around local suspect anchors. Returns null when
 * segmentation would not trim enough input to be worthwhile. */
export function suspectWindows(text: string, spans: readonly { start: number; end: number }[]): NerWindow[] | null {
  if (!text.length || !spans.length) return null;
  const ranges = spans
    .map(span => [Math.max(0, span.start - LOCAL_NER_SEGMENT_CONTEXT_CHARS),
      Math.min(text.length, span.end + LOCAL_NER_SEGMENT_CONTEXT_CHARS)] as const)
    .sort((a, b) => a[0] - b[0]);
  const merged: { start: number; end: number }[] = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range[0] <= last.end) last.end = Math.max(last.end, range[1]);
    else merged.push({ start: range[0], end: range[1] });
  }
  const joinedChars = merged.reduce((total, range) => total + range.end - range.start, 0) + merged.length;
  if (joinedChars >= text.length * LOCAL_NER_SEGMENT_MAX_RATIO) return null;
  return merged.map(range => ({ text: text.slice(range.start, range.end), start: range.start }));
}

/** Map spans grounded in the newline-joined window text back to chunk offsets. */
export function remapWindowSpans<T extends { start: number; end: number; text: string }>(
  spans: readonly T[], windows: readonly NerWindow[],
): T[] {
  const out: T[] = [];
  let offset = 0;
  for (const window of windows) {
    const next = offset + window.text.length + 1; // + newline separator
    for (const span of spans) {
      if (span.start < offset || span.end > next - 1) continue;
      out.push({ ...span, start: span.start - offset + window.start, end: span.end - offset + window.start,
        text: window.text.slice(span.start - offset, span.end - offset) });
    }
    offset = next;
  }
  return out;
}

/** Compare local and model span sets by grounded text + type. Used by shadow
 * mode only; returns counts so no PII ever reaches a log or metric. */
export function compareNerSpans(
  local: readonly LocalNerSpan[],
  model: readonly LocalNerSpan[],
): NerShadowComparison {
  const modelTexts = new Set(model.map(span => span.text));
  const localTexts = new Set(local.map(span => span.text));
  let missingFromLocal = 0;
  let extraInLocal = 0;
  let typeMismatch = 0;
  for (const text of modelTexts) if (!localTexts.has(text)) missingFromLocal++;
  for (const text of localTexts) if (!modelTexts.has(text)) extraInLocal++;
  for (const text of localTexts) {
    if (!modelTexts.has(text)) continue;
    const localTypes = new Set(local.filter(span => span.text === text).map(span => span.type));
    const modelTypes = new Set(model.filter(span => span.text === text).map(span => span.type));
    if ([...localTypes].some(type => !modelTypes.has(type)) || [...modelTypes].some(type => !localTypes.has(type))) typeMismatch++;
  }
  return { localCount: local.length, modelCount: model.length, missingFromLocal, extraInLocal, typeMismatch };
}

/** Sampled, count-only shadow log. No text, tenant, or channel data. */
export function maybeLogNerShadow(
  chars: number,
  comparison: NerShadowComparison,
  sample: () => number = Math.random,
): void {
  if (sample() >= LOCAL_NER_SHADOW_LOG_SAMPLE) return;
  console.log(JSON.stringify({ event: 'ner_shadow', chars, ...comparison }));
}
