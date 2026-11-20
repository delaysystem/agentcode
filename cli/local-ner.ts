/**
 * Fast, dependency-free semantic NER for the in-Worker trust path.
 *
 * Scope: PERSON / ORG / ADDRESS anchors that the existing Llama NER prompt
 * (cli/integrations.ts:178-193) extracts. Structured identifiers (EMAIL,
 * PHONE, IP, CARD, SSN) and street addresses / birthdates remain with the
 * deterministic trust layers, which already run concurrently.
 *
 * Safety contract: this recognizer NEVER silently drops a capitalized
 * candidate it cannot classify. It returns `uncertain: true` and the caller
 * falls back to the full Llama NER, so a missed entity degrades to the
 * existing recall, not to an unprotected payload.
 */

import {
  LOCAL_NER_CITIES,
  LOCAL_NER_MAX_CANDIDATE_TOKENS,
  LOCAL_NER_MAX_CHARS,
  LOCAL_NER_MIN_NAME_TOKENS,
  LOCAL_NER_NON_ENTITY_WORDS,
  LOCAL_NER_ORG_NAMES,
  LOCAL_NER_ORG_SUFFIXES,
} from './local-ner-config.ts';

export interface LocalNerSpan {
  text: string;
  type: string;
  start: number;
  end: number;
}

export interface LocalNerResult {
  spans: LocalNerSpan[];
  /** True when an unknown capitalized candidate needs the LLM backfill. */
  uncertain: boolean;
}

/** Capitalized word sequences, including possessives and hyphenated names. */
const CAPITALIZED_SEQUENCE = /\b[A-Z][A-Za-z'’\-]*(?:[ \t]+[A-Z][A-Za-z'’\-]*)*\b/g;

/** Labeled birthdates, including the copula form ("date of birth is …") that
 * the existing fastDobNet net does not cover (cli/integrations.ts:198). */
const LABELED_DOB = /\b(?:date\s+of\s+birth|birthdate|birthday|dob|born)\b[\s:]+(?:is|on|at)?[\s:]*(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{2,4}|\d{1,2}\s+[A-Za-z]+\s+\d{4}|[A-Za-z]+\s+\d{1,2},\s*\d{4})/gi;

/** Prepositions after which a single capitalized token is a place, not an
 * arbitrary proper noun. Keeps single-token masking conservative. */
const LOCATION_PREPOSITION = /\b(?:in|at|from|near|to|of)\s+$/i;

const isCovered = (start: number, end: number, spans: readonly { start: number; end: number }[]): boolean =>
  spans.some(span => span.start < end && span.end > start);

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

  const spans: LocalNerSpan[] = [];
  let uncertain = false;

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
    const raw = match[0];
    const start = match.index;
    const end = start + raw.length;
    if (isCovered(start, end, deterministicSpans)) continue;

    const tokens = raw.split(/[ \t]+/);
    const lower = tokens.map(token => token.toLowerCase());
    const before = text.slice(Math.max(0, start - 16), start);
    let type: string | null = null;

    if (tokens.length >= LOCAL_NER_MIN_NAME_TOKENS && tokens.length <= LOCAL_NER_MAX_CANDIDATE_TOKENS) {
      // A capitalized multi-token sequence is a name-like PII candidate even
      // when neither token is a gazetteer anchor. Type is chosen conservatively
      // (suffix > city > person); masking is what matters, and a wrong type
      // only changes the synthetic format, never whether the text is masked.
      if (LOCAL_NER_ORG_SUFFIXES.has(lower[lower.length - 1])) type = 'ORG';
      else if (LOCAL_NER_CITIES.has(lower.join(''))) type = 'ADDRESS';
      else if (LOCATION_PREPOSITION.test(before)) type = 'ADDRESS';
      else if (!LOCAL_NER_NON_ENTITY_WORDS.has(lower[0])) type = 'PERSON';
    } else if (tokens.length === 1) {
      if (LOCAL_NER_ORG_NAMES.has(lower[0])) type = 'ORG';
      else if (LOCAL_NER_CITIES.has(lower[0])) type = 'ADDRESS';
      else if (LOCATION_PREPOSITION.test(before)) type = 'ADDRESS';
    }

    if (type) {
      // Grounding is verbatim by construction: the span is the regex match.
      spans.push({ text: raw, type, start, end });
      continue;
    }

    // Benign prose: every token is a known non-entity word.
    if (lower.every(token => LOCAL_NER_NON_ENTITY_WORDS.has(token))) continue;
    // Unknown capitalized candidate: fail closed to the LLM.
    uncertain = true;
  }

  return { spans, uncertain };
}
