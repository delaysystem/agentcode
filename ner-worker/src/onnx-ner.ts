/**
 * In-Worker ONNX NER wrapper.
 *
 * Runs the embedded quantized TinyBERT CoNLL-03 model through the Rust/WASM
 * engine (crates/ner_engine). The tokenizer is the model's own WordPiece
 * vocabulary; spans are grounded to exact UTF-16 offsets in the input.
 *
 * This is a semantic layer only. Structured PII and deterministic nets remain
 * with the existing trust path, and the caller merges/validates spans.
 */

import nerWasm from './ner_engine.wasm';
import tokenizerData from './ner-tokenizer.json';
import type { LocalNerSpan } from './local-ner.ts';
import { LOCAL_NER_FALSE_POSITIVE_FRAGMENTS, LOCAL_NER_MIN_CONFIDENCE,
  LOCAL_NER_MIN_SPAN_CHARS, LOCAL_NER_PERSON_SURNAMES,
  LOCAL_NER_RESULT_CACHE_MAX } from './local-ner-config.ts';

/** CoNLL-03 BIO label groups: 0 O, 1-2 PER, 3-4 ORG, 5-6 LOC, 7-8 MISC. */
const LABEL_NONE = 0;
const LABEL_GROUPS = [
  { start: 1, type: 'PERSON' },
  { start: 3, type: 'ORG' },
  { start: 5, type: 'ADDRESS' },
] as const;

/** Max WordPiece tokens the model accepts, including [CLS] and [SEP]. */
const MAX_TOKENS = 512;
const CLS_ID = 101;
const SEP_ID = 102;

const vocab: Map<string, number> = new Map(
  Object.entries((tokenizerData as { model: { vocab: Record<string, number> } }).model.vocab),
);

interface Token {
  id: number;
  start: number;
  end: number;
}

interface Engine {
  memory: WebAssembly.Memory;
  ner_init(): number;
  ner_alloc(len: number): number;
  ner_free(ptr: number, len: number): void;
  ner_free_result(ptr: number): void;
  ner_scan(ptr: number, len: number): number;
}

let engine: Engine | null = null;
let initMs = -1;
/** Increments once per real engine init; resets only if the isolate is replaced. */
let initCount = 0;
const resultCache = new Map<string, { spans: LocalNerSpan[]; needsModel: boolean }>();

const DIACRITICS = /\p{M}/gu;
const WORD = /[\p{L}\p{N}]+/gu;

/** BertTokenizer-compatible lowercase + accent-stripped basic tokenization. */
const normalize = (text: string): string =>
  text.toLowerCase().normalize('NFD').replace(DIACRITICS, '');

/** Greedy longest-match WordPiece against the model vocabulary. */
function wordpiece(word: string, start: number): Token[] {
  const tokens: Token[] = [];
  let cursor = 0;
  while (cursor < word.length) {
    let end = word.length;
    let id = -1;
    while (end > cursor) {
      const piece = (cursor === 0 ? '' : '##') + word.slice(cursor, end);
      const found = vocab.get(piece);
      if (found !== undefined) { id = found; break; }
      end--;
    }
    if (id < 0) {
      // [UNK] covers unknown characters; offsets still ground to the source.
      tokens.push({ id: 100, start: start + cursor, end: start + cursor + 1 });
      cursor++;
      continue;
    }
    tokens.push({ id, start: start + cursor, end: start + end });
    cursor = end;
  }
  return tokens;
}

/** Basic tokenization + WordPiece with exact source offsets. */
export function tokenizeForNer(text: string): Token[] {
  const normalized = normalize(text);
  const out: Token[] = [];
  WORD.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORD.exec(normalized)) !== null) {
    out.push(...wordpiece(match[0], match.index));
    if (out.length >= MAX_TOKENS - 2) break;
  }
  return out.slice(0, MAX_TOKENS - 2);
}

function readString(engine: Engine, ptr: number): string {
  const bytes = new Uint8Array(engine.memory.buffer);
  let end = ptr;
  while (bytes[end] !== 0) end++;
  const value = new TextDecoder().decode(bytes.slice(ptr, end));
  engine.ner_free_result(ptr);
  return value;
}

function getEngine(): Engine {
  if (engine) return engine;
  // tract pulls in a WASM RNG; provide the JS side of its wasm-bindgen imports.
  let memory: WebAssembly.Memory;
  const noop = () => {};
  const imports = {
    __wbindgen_placeholder__: {
      __wbindgen_describe: noop,
      __wbg_getRandomValues_8b6f1f663e6f188d: (ptr: number, len: number) => {
        crypto.getRandomValues(new Uint8Array(memory.buffer, ptr, len));
      },
      __wbindgen_object_drop_ref: noop,
    },
    __wbindgen_externref_xform__: {
      __wbindgen_externref_statics_end: noop,
      __wbindgen_externref_table_set_null: noop,
      __wbindgen_externref_table_grow: () => 0,
    },
  };
  const instance = new WebAssembly.Instance(nerWasm, imports);
  memory = (instance.exports as unknown as { memory: WebAssembly.Memory }).memory;
  engine = { memory, ...(instance.exports as unknown as Omit<Engine, 'memory'>) };
  const started = Date.now();
  const initPtr = engine.ner_init();
  const initResult = JSON.parse(readString(engine, initPtr)) as { ok?: boolean; error?: string };
  if (!initResult.ok) throw new Error(`ONNX_NER_INIT_FAILED: ${initResult.error ?? 'unknown'}`);
  initMs = Date.now() - started;
  initCount++;
  return engine;
}

export interface OnnxNerResult {
  spans: LocalNerSpan[];
  initMs: number;
  initCount: number;
  labels: number[];
  scores: number[];
  /** True when any span is too uncertain to use without the model fallback. */
  needsModel: boolean;
}

/** Run the ONNX NER and return grounded PERSON/ORG/ADDRESS spans. */
export function onnxNer(text: string): OnnxNerResult {
  const empty = { spans: [], initMs, initCount, labels: [], scores: [], needsModel: false };
  if (!text) return empty;
  const cached = resultCache.get(text);
  if (cached) return { ...cached, initMs, initCount, labels: [], scores: [] };
  const active = getEngine();
  const tokens = tokenizeForNer(text);
  if (!tokens.length) return empty;
  const ids = [CLS_ID, ...tokens.map((token) => token.id), SEP_ID];
  const request = JSON.stringify({ input_ids: ids, attention_mask: ids.map(() => 1) });
  const bytes = new TextEncoder().encode(request);
  const ptr = active.ner_alloc(bytes.length);
  new Uint8Array(active.memory.buffer, ptr, bytes.length).set(bytes);
  const resultPtr = active.ner_scan(ptr, bytes.length);
  active.ner_free(ptr, bytes.length);
  const parsed = JSON.parse(readString(active, resultPtr)) as
    { labels?: number[]; scores?: number[]; error?: string };
  if (!parsed.labels) throw new Error(`ONNX_NER_FAILED: ${parsed.error ?? 'unknown'}`);
  const scores = parsed.scores ?? [];
  const spans = decodeNerLabels(text, tokens, parsed.labels, scores);
  const needsModel = spans.some((span) => (span.confidence ?? 1) < LOCAL_NER_MIN_CONFIDENCE);
  if (resultCache.size >= LOCAL_NER_RESULT_CACHE_MAX) resultCache.delete(resultCache.keys().next().value!);
  resultCache.set(text, { spans, needsModel });
  return { spans, initMs, initCount, labels: parsed.labels, scores, needsModel };
}

/** Group CoNLL BIO labels into verbatim, offset-accurate entity spans. */
export function decodeNerLabels(
  text: string, tokens: Token[], labels: number[], scores: readonly number[] = [],
): LocalNerSpan[] {
  const spans: LocalNerSpan[] = [];
  let open: { type: string; start: number; end: number; score: number } | null = null;
  const emit = () => {
    if (!open) return;
    spans.push({ text: text.slice(open.start, open.end), type: open.type,
      start: open.start, end: open.end, confidence: open.score });
    open = null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const label = labels[i + 1] ?? LABEL_NONE; // token 0 is [CLS]
    const confidence = scores[i + 1] ?? 1;
    const group = LABEL_GROUPS.find((candidate) => label >= candidate.start && label < candidate.start + 2);
    const type = group?.type ?? null;
    const isStart = LABEL_GROUPS.some((candidate) => label === candidate.start);
    if (type && (!open || open.type !== type)) {
      emit();
      open = { type, start: tokens[i].start, end: tokens[i].end, score: confidence };
    } else if (type && isStart && open) {
      // Some quantized checkpoints emit B- for every subword; adjacent
      // same-type starts are one entity, not several.
      open.end = tokens[i].end;
      open.score = Math.min(open.score, confidence);
    } else if (open && type === open.type) {
      open.end = tokens[i].end;
      open.score = Math.min(open.score, confidence);
    } else if (open && !type) {
      emit();
    }
  }
  emit();
  return spans.filter((span) => {
    if (span.text.trim().length < LOCAL_NER_MIN_SPAN_CHARS) return false;
    return !LOCAL_NER_FALSE_POSITIVE_FRAGMENTS.has(span.text.trim().toLowerCase());
  }).map((span) => {
    const words = span.text.trim().split(/\s+/);
    if (words.length === 2 && LOCAL_NER_PERSON_SURNAMES.has(words[1].toLowerCase())) {
      return { ...span, type: 'PERSON' };
    }
    return span;
  });
}

/** Dev benchmark: clear the exact-text cache so repeated evals pay full cost. */
export function clearNerResultCache(): void { resultCache.clear(); }

/** Exposed for the dev bench: verify the model was initialized. */
export function onnxNerInitMs(): number { return initMs; }
