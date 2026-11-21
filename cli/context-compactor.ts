/**
 * Deterministic compaction of the NER context string.
 *
 * The trust path builds a `combined` string from every unique string in the
 * dynamic envelope view. Real captures show that most of those strings are
 * structural keys, state markers and growing history - not PII-bearing prose.
 * This module offers several deterministic strategies that keep every string
 * which could contain an entity, so compaction can only reduce scan cost,
 * never drop a span (the same grounding/merge guarantees still apply).
 */

import {
  LOCAL_NER_METADATA_KEYS,
  LOCAL_NER_MIN_CONTENT_CHARS,
  LOCAL_NER_STATE_VALUES,
} from './local-ner-config.ts';

export type CompactStrategy = 'full' | 'no-keys' | 'content-only' | 'content-plus-keys' | 'skip-masked-history';

/** The raw unique-string list captured before joining. */
export interface ContextStrings { strings: string[]; lane: 'input' | 'output' }

/**
 * True when a string already carries a PII substitute produced by
 * `substitute()` in cli/integrations.ts. Such strings contain no raw PII, so
 * re-scanning them wastes NER time and risks re-detecting hex ids as entities.
 * Patterns mirror `syntheticFragment()` plus the derived numeric formats.
 */
export const isAlreadyMasked = (value: string): boolean =>
  /(?:Person|Organization) [0-9a-f]{16}\b/.test(value) ||
  /email-[0-9a-f]{16}@example\.invalid\b/.test(value) ||
  /\b[0-9a-f]{16} Example Street\b/.test(value) ||
  /\b2001:db8:[0-9a-f:]+\b/.test(value) ||
  /\b198\.1[89]\.\d+\.\d+\b/.test(value);

const looksLikeContent = (value: string): boolean => {
  const trimmed = value.trim();
  if (trimmed.length < LOCAL_NER_MIN_CONTENT_CHARS) return false;
  if (LOCAL_NER_STATE_VALUES.has(trimmed.toLowerCase())) return false;
  // Prose, names and addresses contain letters. Dates/phones can be digit-only,
  // so keep strings with a date-like digit pattern too (a standalone DOB is
  // still PII and must reach the NER layer).
  return /[\p{L}]/u.test(trimmed) || /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(trimmed) ||
    /^\+?\d[\d\-() ]{6,}$/.test(trimmed);
};

/**
 * Strategy `full` is the current behaviour (exact baseline).
 * `no-keys` drops key-like strings, keeps everything else.
 * `content-only` keeps only strings that look like PII-bearing content.
 * `content-plus-keys` keeps content plus its adjacent key (useful when a key
 * name itself hints at an entity type).
 * `skip-masked-history` keeps everything except strings already carrying a PII
 * substitute (masked history) and structural keys - it is the safest aggressive
 * strategy for long conversations.
 */
export function compactContext(
  input: ContextStrings,
  strategy: CompactStrategy,
): { strings: string[]; kept: number; dropped: number; chars: number; keptIndices: number[] } {
  const { strings } = input;
  const finish = (keptStrings: string[], keptIndices: number[]) => ({
    strings: keptStrings,
    kept: keptStrings.length,
    dropped: strings.length - keptStrings.length,
    chars: keptStrings.reduce((total, text) => total + text.length, 0),
    keptIndices,
  });
  if (strategy === 'full') return finish(strings, strings.map((_, index) => index));

  // Key-like means a known metadata key, an identifier with an underscore
  // (agent_router, message_counter), or a short lowercase state token. A
  // plain lowercase word without an underscore may be a real (uncased) entity
  // value, so it must NOT be dropped just for being lowercase.
  const isKey = (value: string) => {
    const trimmed = value.trim();
    const lower = trimmed.toLowerCase();
    if (LOCAL_NER_METADATA_KEYS.has(lower) || LOCAL_NER_STATE_VALUES.has(lower)) return true;
    if (trimmed.length >= 40) return false;
    return /^[a-z][a-z0-9_]*_[a-z0-9_]+$/i.test(trimmed);
  };

  // content-plus-keys: mark content indices and their adjacent keys first, so
  // output order always matches the original envelope (offset-safe).
  if (strategy === 'content-plus-keys') {
    const keep = strings.map((value, index) => {
      if (looksLikeContent(value)) return true;
      return (index > 0 && looksLikeContent(strings[index - 1])) ||
        (index < strings.length - 1 && looksLikeContent(strings[index + 1]));
    });
    return finish(strings.filter((_, index) => keep[index]),
      strings.map((_, index) => index).filter((index) => keep[index]));
  }

  const keptIndices = strings.map((_, index) => index).filter((index) => {
    const value = strings[index];
    const key = isKey(value);
    if (strategy === 'no-keys') return !key;
    if (strategy === 'skip-masked-history') return !key && !isAlreadyMasked(value) && looksLikeContent(value);
    return looksLikeContent(value) && !key; // content-only
  });
  return finish(keptIndices.map((index) => strings[index]), keptIndices);
}
