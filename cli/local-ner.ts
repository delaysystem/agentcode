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
  LOCAL_NER_MAX_CHARS,
  LOCAL_NER_MIN_NAME_TOKENS,
  LOCAL_NER_NON_ENTITY_WORDS,
  LOCAL_NER_ORG_NAMES,
  LOCAL_NER_ORG_SUFFIXES,
  LOCAL_NER_SHADOW_LOG_SAMPLE,
  LOCAL_NER_TITLE_PREFIXES,
  LOCAL_NER_UPPERCASE,
} from './local-ner-config.ts';

export interface LocalNerSpan {
  text: string;
  type: string;
  start: number;
  end: number;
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
): LocalNerResult {
  if (!text.length) return { spans: [], uncertain: false };
  // Oversize input is the caller's chunker's job; refuse rather than
  // half-scan (the caller then uses the LLM path for the whole chunk).
  if (text.length > LOCAL_NER_MAX_CHARS) return { spans: [], uncertain: true };
  // No uppercase anywhere means there is no casing signal for proper nouns.
  // Guessing would either leak a lowercase name or over-mask ordinary words,
  // so the whole chunk goes to the model. Deterministic nets still run.
  if (!LOCAL_NER_UPPERCASE.test(text)) return { spans: [], uncertain: true };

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

  return { spans, uncertain };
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
