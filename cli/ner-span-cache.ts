import { assert, hash } from './common.ts';

/** A PII span. Offsets are relative to whichever text the span was found in (line, window, or combined). */
export interface NerSpan { text: string; type: string; start: number; end: number }
export interface NerLine { text: string; start: number; end: number }
export interface FastNerEntity { text: string; type: string }

/** Splits combined detection text into lines with offsets (offsets exclude the '\n' separator). */
export function splitNerLines(combined: string): NerLine[] {
  const lines: NerLine[] = [];
  let start = 0;
  for (let i = 0; i < combined.length; i++) {
    if (combined[i] === '\n') { lines.push({ text: combined.slice(start, i), start, end: i }); start = i + 1; }
  }
  lines.push({ text: combined.slice(start), start, end: combined.length });
  return lines;
}

/** Grounds NER entities to exact chunk offsets. Mirrors the trust worker's
 * grounding: bare identifiers alone on a line are schema, not entities. */
export function groundFastNerEntities(entities: FastNerEntity[], text: string): NerSpan[] {
  const spans: NerSpan[] = [];
  for (const item of entities) {
    if (!item || typeof item !== 'object' || typeof item.text !== 'string' || typeof item.type !== 'string') continue;
    const entityText = item.text.trim();
    let entityType = item.type.toUpperCase();
    if (!entityText) continue;
    if (/^[\p{P}\p{Z}\p{S}]+$/u.test(entityText)) continue;
    // Bare fragments under 4 digits carry no entity identity (no taxonomy
    // type matches them); masking them corrupts every number they hide in.
    if (/^\d{1,3}$/.test(entityText)) continue;
    if (entityType === 'NAME') entityType = 'PERSON';
    else if (entityType === 'LOCATION' || entityType === 'CITY') entityType = 'ADDRESS';
    else if (entityType === 'COMPANY' || entityType === 'ORGANIZATION') entityType = 'ORG';
    if (entityType !== 'PERSON' && entityType !== 'ADDRESS' && entityType !== 'ORG' && entityType !== 'DOB') continue;
    const identifierLike = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(entityText);
    let searchIdx = 0;
    while (searchIdx < text.length) {
      const idx = text.indexOf(entityText, searchIdx);
      if (idx === -1) break;
      const end = idx + entityText.length;
      const lineStart = idx === 0 || text[idx - 1] === '\n' || text[idx - 1] === '\r';
      const lineEnd = end === text.length || text[end] === '\n' || text[end] === '\r';
      if (identifierLike && lineStart && lineEnd) { searchIdx = end; continue; }
      spans.push({ text: entityText, type: entityType, start: idx, end });
      searchIdx = end;
    }
  }
  return spans;
}

/** Re-grounds cached entities to one line. Applies the grounding rules that
 * can fire within a single line (whole-line identifiers, numeric fragments);
 * entity texts/types arrive already trimmed and taxonomy-filtered from the
 * original detection. Multi-line entities never reground here: they reground
 * globally against the combined text instead. */
export function regroundNerEntities(entities: FastNerEntity[], lineText: string, lineStart: number): NerSpan[] {
  const spans: NerSpan[] = [];
  const seen = new Set<string>();
  for (const item of entities) {
    const entityText = item?.text;
    if (typeof entityText !== 'string' || !entityText || entityText.includes('\n') || typeof item.type !== 'string') continue;
    const identifierLike = /^[\p{L}_][\p{L}\p{N}_]*$/u.test(entityText);
    let searchIdx = 0;
    while (searchIdx + entityText.length <= lineText.length) {
      const idx = lineText.indexOf(entityText, searchIdx);
      if (idx === -1) break;
      const end = idx + entityText.length;
      searchIdx = end;
      if (/^\d{1,3}$/.test(entityText)) continue;
      if (identifierLike && idx === 0 && end === lineText.length) continue;
      const key = idx + ':' + end + ':' + item.type;
      if (seen.has(key)) continue;
      seen.add(key);
      spans.push({ text: entityText, type: item.type, start: lineStart + idx, end: lineStart + end });
    }
  }
  return spans;
}

export interface NerObserveToken {
  text: string;
  lines: NerLine[];
  scope: unknown[];
  mode: string;
  restoreLine: (line: string) => string;
}
export interface NerScanWindow { text: string; start: number; end: number; token: NerObserveToken; batch?: NerBatchSegment[] }
export interface NerPlan { cached: NerSpan[]; span: NerScanWindow | null; seams: NerScanWindow[] }
/** One real-coordinate run inside a synthetic batched window. Synthetic and
 * real slices hold identical text, so offsets translate exactly. */
export interface NerBatchSegment { synStart: number; synEnd: number; realStart: number; realEnd: number; token: NerObserveToken }
/** Join marker between batched runs. Offset-based remapping never matches it
 * by content, deterministic single-line nets cannot span it, and the NER
 * prompt already instructs the model to ignore masked block characters. */
export const NER_BATCH_DELIMITER = '█'.repeat(16);
/** Remaps synthetic-batch detection spans to real combined offsets. Spans
 * touching a batch delimiter or crossing a run join are phantom by
 * construction (their parts are non-adjacent in reality) and are dropped;
 * every other span translates exactly. Per-segment spans return in
 * segment-token coordinates for observation. */
export function remapBatchedSpans(spans: NerSpan[], batch: NerBatchSegment[]): { real: NerSpan[]; perSegment: { token: NerObserveToken; spans: NerSpan[] }[] } {
  const perSegment = batch.map(segment => ({ token: segment.token, spans: [] as NerSpan[] }));
  const real: NerSpan[] = [];
  for (const span of spans) {
    assert(span && Number.isInteger(span.start) && Number.isInteger(span.end) && span.start >= 0 && span.end > span.start
      && typeof span.text === 'string' && span.text.length > 0 && typeof span.type === 'string', 'TRUST_RESPONSE_INVALID');
    const index = batch.findIndex(segment => span.start >= segment.synStart && span.end <= segment.synEnd);
    if (index < 0) continue;
    const segment = batch[index];
    const start = span.start - segment.synStart + segment.realStart;
    const end = span.end - segment.synStart + segment.realStart;
    real.push({ text: span.text, type: span.type, start, end });
    perSegment[index].spans.push({ text: span.text, type: span.type, start: span.start - segment.synStart, end: span.end - segment.synStart });
  }
  return { real, perSegment };
}

interface LineEntry { spans: NerSpan[]; entities: FastNerEntity[]; expires: number }

/** Cross-turn entry lifetime. Detector weights are versioned outside this
 * service; the TTL bounds how long spans from an older model can satisfy a
 * later turn. Within a turn the TTL never fires (turns run for seconds). */
export const NER_SPAN_CACHE_TTL_MS = 3600000;

/** Cross-round NER span cache. Round N+1 inputs contain round N outputs, so
 * already-scanned lines are never re-detected: exact (verbatim) lines reuse
 * their spans, substituted lines (known PII replaced by synthetics) reground
 * their cached entities, and only the single span covering unseen lines is
 * re-scanned. Multi-line spans reground globally by content; line pairs never
 * scanned adjacently before get small seam windows so boundary entities that
 * only exist in the new adjacency are still found.
 *
 * The cache only ever ADDS spans for unscanned text; spans for scanned text
 * come from the detector (unioned with cached spans), so detection fails
 * closed and recall can only stay equal or improve versus re-detection. */
export class NerSpanCache {
  private lines = new Map<string, LineEntry>();
  private pairs = new Map<string, number>();
  private multi = new Map<string, { text: string; type: string; expires: number }>();
  constructor(
    private caps = { lines: 2048, pairs: 4096, multi: 256 },
    private ttlMs: number = NER_SPAN_CACHE_TTL_MS,
    private now: () => number = Date.now,
  ) {}

  private lineKey(scope: unknown[], mode: string, text: string) { return hash([scope, mode, 'ner-line', text]); }
  private pairKey(scope: unknown[], mode: string, first: string, second: string) { return hash([scope, mode, 'ner-pair', first, second]); }
  private liveLine(key: string): LineEntry | undefined {
    const entry = this.lines.get(key);
    if (entry === undefined) return undefined;
    if (entry.expires <= this.now()) { this.lines.delete(key); return undefined; }
    return entry;
  }
  private livePair(key: string): boolean {
    const expires = this.pairs.get(key);
    if (expires === undefined) return false;
    if (expires <= this.now()) { this.pairs.delete(key); return false; }
    return true;
  }

  plan(combined: string, opts: { scope: unknown[]; mode: string; restoreLine: (line: string) => string; batch?: boolean }): NerPlan {
    const { scope, mode, restoreLine } = opts;
    const batching = opts.batch !== false;
    const lines = splitNerLines(combined);
    const cached: NerSpan[] = [];
    const state: { unseen: boolean; spans: NerSpan[] }[] = [];
    for (const line of lines) {
      if (!line.text) { state.push({ unseen: false, spans: [] }); continue; }
      const exact = this.liveLine(this.lineKey(scope, mode, line.text));
      if (exact) {
        const spans = exact.spans.map(span => ({ ...span, start: span.start + line.start, end: span.end + line.start }));
        state.push({ unseen: false, spans });
        cached.push(...spans);
        continue;
      }
      const restored = restoreLine(line.text);
      const prior = restored !== line.text ? this.liveLine(this.lineKey(scope, mode, restored)) : undefined;
      if (prior) {
        // The line's real content was fully scanned before; only known
        // substitutions changed it. Regrounded entities that survive are
        // real PII still present; substituted-away entities find nothing.
        const spans = regroundNerEntities(prior.entities, line.text, line.start);
        state.push({ unseen: false, spans });
        cached.push(...spans);
        this.storeLine(scope, mode, line.text, {
          spans: spans.map(span => ({ ...span, start: span.start - line.start, end: span.end - line.start })),
          entities: prior.entities,
          expires: this.now() + this.ttlMs,
        });
        continue;
      }
      state.push({ unseen: true, spans: [] });
    }
    // Multi-line spans (PEM blocks, cross-line entities) reground globally by
    // exact content: substituted-away text finds nothing, intact text grounds.
    const tick = this.now();
    for (const [key, entry] of this.multi) {
      if (entry.expires <= tick) { this.multi.delete(key); continue; }
      const { text, type } = entry;
      let from = 0;
      while (from + text.length <= combined.length) {
        const idx = combined.indexOf(text, from);
        if (idx === -1) break;
        cached.push({ text, type, start: idx, end: idx + text.length });
        from = idx + (text.length || 1);
        if (cached.length > 4096) throw new Error('PII_MAPPING_BUDGET_EXHAUSTED');
      }
    }
    // Restored texts memoize pair keys: substitution changes line text but
    // never its real adjacency, so restored pairs avoid seam storms.
    const restoredMemo = new Map<number, string>();
    const restoredAt = (i: number) => {
      let text = restoredMemo.get(i);
      if (text === undefined) { text = restoreLine(lines[i].text); restoredMemo.set(i, text); }
      return text;
    };
    let firstUnseen = -1, lastUnseen = -1;
    state.forEach((entry, i) => { if (entry.unseen) { if (firstUnseen < 0) firstUnseen = i; lastUnseen = i; } });
    // spanLo/spanHi keep the contiguous unseen range (± context) so seam
    // detection below is unchanged; the scan window itself is chosen after.
    const spanLo = firstUnseen >= 0 ? Math.max(0, firstUnseen - 1) : -1;
    const spanHi = firstUnseen >= 0 ? Math.min(lines.length - 1, lastUnseen + 1) : -1;
    // New adjacencies of two cached lines outside the span: a multi-line
    // entity spanning them was never scanned, so each run gets one window.
    const seamRanges: { lo: number; hi: number }[] = [];
    let runStart = -1;
    const flushRun = (runEnd: number) => {
      if (runStart < 0) return;
      let lo = runStart, hi = runEnd + 1;
      if (lo > 0 && !state[lo - 1].unseen) lo--;
      if (hi < lines.length - 1 && !state[hi + 1].unseen) hi++;
      // Runs of only empty lines carry no entities; scanning them would burn
      // detection calls on bare newlines.
      if (!lines.slice(lo, hi + 1).every(line => !line.text)) seamRanges.push({ lo, hi });
      runStart = -1;
    };
    for (let i = 0; i + 1 < lines.length; i++) {
      const insideSpan = spanLo >= 0 && i >= spanLo && i + 1 <= spanHi;
      const fresh = !state[i].unseen && !state[i + 1].unseen && !insideSpan
        && !this.livePair(this.pairKey(scope, mode, restoredAt(i), restoredAt(i + 1)));
      if (fresh) { if (runStart < 0) runStart = i; }
      else if (runStart >= 0) { flushRun(i - 1); }
    }
    if (runStart >= 0) flushRun(lines.length - 2);
    let span: NerScanWindow | null = null;
    const seams: NerScanWindow[] = [];
    if (firstUnseen < 0) {
      // No unseen lines: pure-seam path, unchanged. Pathological reorder
      // (many seams) still falls back to one full-combined scan.
      if (seamRanges.length > 2) {
        span = this.window(combined, lines, 0, lines.length - 1, scope, mode, restoreLine);
      } else {
        for (const range of seamRanges) seams.push(this.window(combined, lines, range.lo, range.hi, scope, mode, restoreLine));
      }
      return { cached, span, seams };
    }
    // Unseen lines present: disjoint scan runs batch into one synthetic
    // window (delimiter-separated, offset-remapped by the caller) when that
    // scans less than the contiguous span; otherwise the contiguous span.
    // Either way the round costs a single detection call.
    const runs = this.mergeRuns(lines, state, seamRanges);
    const contiguousLo = Math.min(spanLo, ...seamRanges.map(r => r.lo));
    const contiguousHi = Math.max(spanHi, ...seamRanges.map(r => r.hi));
    if (runs.length <= 1 || !batching) {
      // A single merged run is exactly the contiguous span: byte parity.
      // Batching disabled (kill switch or legacy mode) also scans it.
      const range = runs.length <= 1 ? runs[0] : { lo: contiguousLo, hi: contiguousHi };
      span = this.window(combined, lines, range.lo, range.hi, scope, mode, restoreLine);
      return { cached, span, seams };
    }
    const batch = this.batchRuns(combined, lines, runs, scope, mode, restoreLine);
    const contiguousLen = lines[contiguousHi].end - lines[contiguousLo].start;
    if (batch.text.length >= contiguousLen) {
      span = this.window(combined, lines, contiguousLo, contiguousHi, scope, mode, restoreLine);
      return { cached, span, seams };
    }
    span = { text: batch.text, start: 0, end: batch.text.length, token: batch.segments[0].token, batch: batch.segments };
    return { cached, span, seams };
  }

  /** Merges expanded unseen runs (±1 context line) with seam ranges into
   * disjoint real-coordinate runs. Overlapping, adjacent, and all-empty-gap
   * runs merge (empty lines carry no entities, and contiguity there matches
   * the unbatched span); cached gap lines stay out of every run. */
  private mergeRuns(lines: NerLine[], state: { unseen: boolean; spans: NerSpan[] }[], seamRanges: { lo: number; hi: number }[]): { lo: number; hi: number }[] {
    const runs: { lo: number; hi: number }[] = [];
    let start = -1;
    const flush = (end: number) => {
      if (start < 0) return;
      runs.push({ lo: Math.max(0, start - 1), hi: Math.min(lines.length - 1, end + 1) });
      start = -1;
    };
    state.forEach((entry, i) => { if (entry.unseen) { if (start < 0) start = i; } else if (start >= 0) flush(i - 1); });
    if (start >= 0) flush(lines.length - 1);
    for (const range of seamRanges) runs.push({ lo: range.lo, hi: range.hi });
    runs.sort((a, b) => a.lo - b.lo || a.hi - b.hi);
    const merged: { lo: number; hi: number }[] = [];
    for (const run of runs) {
      const last = merged[merged.length - 1];
      if (!last) { merged.push({ ...run }); continue; }
      const gap = lines.slice(last.hi + 1, run.lo);
      if (run.lo <= last.hi + 1 || gap.every(line => !line.text)) last.hi = Math.max(last.hi, run.hi);
      else merged.push({ ...run });
    }
    return merged;
  }

  /** Joins disjoint runs into one synthetic scan text. Each segment keeps its
   * real-coordinate observe token so pairs and multi-line spans record
   * against true adjacency only; join-boundary pairs are never observed. */
  private batchRuns(combined: string, lines: NerLine[], runs: { lo: number; hi: number }[], scope: unknown[], mode: string, restoreLine: (line: string) => string): { text: string; segments: NerBatchSegment[] } {
    const join = '\n' + NER_BATCH_DELIMITER + '\n';
    const slices = runs.map(run => combined.slice(lines[run.lo].start, lines[run.hi].end));
    const segments: NerBatchSegment[] = [];
    let syn = 0;
    runs.forEach((run, i) => {
      if (i > 0) syn += join.length;
      const text = slices[i];
      const realStart = lines[run.lo].start, realEnd = lines[run.hi].end;
      segments.push({ synStart: syn, synEnd: syn + text.length, realStart, realEnd, token: { text, lines: splitNerLines(text), scope, mode, restoreLine } });
      syn += text.length;
    });
    return { text: slices.join(join), segments };
  }

  private window(combined: string, lines: NerLine[], lo: number, hi: number, scope: unknown[], mode: string, restoreLine: (line: string) => string): NerScanWindow {
    const start = lines[lo].start, end = lines[hi].end;
    const text = combined.slice(start, end);
    const token: NerObserveToken = { text, lines: splitNerLines(text), scope, mode, restoreLine };
    return { text, start, end, token };
  }

  private storeLine(scope: unknown[], mode: string, text: string, entry: LineEntry) {
    if (!text) return;
    this.lines.set(this.lineKey(scope, mode, text), entry);
    if (this.lines.size > this.caps.lines) this.lines.delete(this.lines.keys().next().value!);
  }

  /** Records window detection results: single-line spans union into their
   * line entries (clean lines gain empty entries so they hit next round),
   * multi-line spans join the global reground store, and every scanned
   * adjacency joins the pair set. Unions are monotonic: cache writes can
   * only add recall, never remove it. */
  observe(token: NerObserveToken, spans: NerSpan[]): void {
    const { scope, mode, restoreLine } = token;
    const expires = this.now() + this.ttlMs;
    const valid = spans.filter(span => Number.isInteger(span.start) && Number.isInteger(span.end)
      && span.start >= 0 && span.end <= token.text.length && span.start < span.end
      && typeof span.type === 'string' && typeof span.text === 'string' && span.text.length > 0);
    for (const line of token.lines) {
      if (!line.text) continue;
      const key = this.lineKey(scope, mode, line.text);
      const entry = this.liveLine(key) ?? { spans: [], entities: [], expires };
      entry.expires = expires;
      const have = new Set(entry.spans.map(span => span.start + ':' + span.end + ':' + span.type));
      const haveEntities = new Set(entry.entities.map(entity => entity.text + ':' + entity.type));
      for (const span of valid) {
        if (span.start < line.start || span.end > line.end) continue;
        const relative = { text: span.text, type: span.type, start: span.start - line.start, end: span.end - line.start };
        const spanKey = relative.start + ':' + relative.end + ':' + relative.type;
        if (have.has(spanKey)) continue;
        have.add(spanKey);
        entry.spans.push(relative);
        const entityKey = span.text + ':' + span.type;
        if (!haveEntities.has(entityKey)) { haveEntities.add(entityKey); entry.entities.push({ text: span.text, type: span.type }); }
      }
      this.storeLine(scope, mode, line.text, entry);
    }
    for (const span of valid) {
      const single = token.lines.some(line => line.text && span.start >= line.start && span.end <= line.end);
      if (single) continue;
      const key = hash([scope, mode, 'ner-multi', span.text]);
      if (this.multi.get(key)?.expires !== expires) {
        this.multi.delete(key);
        this.multi.set(key, { text: span.text, type: span.type, expires });
        if (this.multi.size > this.caps.multi) this.multi.delete(this.multi.keys().next().value!);
      }
    }
    for (let i = 0; i + 1 < token.lines.length; i++) {
      const pair = this.pairKey(scope, mode, restoreLine(token.lines[i].text), restoreLine(token.lines[i + 1].text));
      // Delete-then-set refreshes recency: hot seams stay cached, ancient
      // ones evict first. Re-observation is fresh evidence, so it also
      // refreshes the entry lifetime.
      this.pairs.delete(pair);
      this.pairs.set(pair, expires);
      if (this.pairs.size > this.caps.pairs) {
        const oldest = this.pairs.keys().next().value!;
        this.pairs.delete(oldest);
      }
    }
  }

  /** Drops every cached line, pair, and multi-line span. */
  clear(): void {
    this.lines.clear();
    this.pairs.clear();
    this.multi.clear();
  }
}

/** Isolate-local shared span cache for cross-turn reuse.
 *
 * Request entry points hand this instance to the per-request pipeline so
 * turn N+1 reuses turn N's scanned lines instead of re-detecting full
 * history. Keys already scope tenant + session + mode + exact text, so
 * sessions never see each other's spans; entries expire after
 * {@link NER_SPAN_CACHE_TTL_MS} and the maps stay FIFO-capped. Eviction or
 * expiry only ever causes re-detection, never a missed span.
 */
let sharedNerSpanCacheInstance: NerSpanCache | null = null;

export function sharedNerSpanCache(): NerSpanCache {
  return sharedNerSpanCacheInstance ?? (sharedNerSpanCacheInstance = new NerSpanCache());
}

/** Test-only reset for the shared span cache. Not RPC-exposed. */
export function clearSharedNerSpanCache(): void {
  sharedNerSpanCacheInstance = null;
}
