#!/usr/bin/env bun
/** Measure deterministic context-compaction strategies on real captured NER envelopes.
 *
 * Usage: NER_CONTEXT_URL=<web-stack> NER_SCAN_URL=<ner-worker> \
 *        bun scripts/bench-context-compact.ts
 *
 * Requires a web stack started with TRUST_DUMP_CONTEXT=1 and NER_BENCH=1, plus
 * a dedicated NER worker. Uses the real /api/dev/ner-context captures, compacts
 * each with every strategy, and sends the result to the real NER engine.
 * Reports chars scanned, latency and whether the expected entities survive.
 */
const webUrl = process.env.NER_CONTEXT_URL ?? 'http://127.0.0.1:3107';
const scanUrl = process.env.NER_SCAN_URL ?? 'http://127.0.0.1:8898';
import { compactContext, type CompactStrategy } from '../cli/context-compactor.ts';

const STRATEGIES: CompactStrategy[] = ['full', 'no-keys', 'content-only', 'content-plus-keys'];
const ENTITIES = ['Alice Johnson', '42 Oak Street', 'Springfield', 'Acme Corp', 'Bob Smith'];

const captured = await fetch(webUrl + '/api/dev/ner-context').then((response) => response.json())
  .catch((error) => { throw new Error(`context endpoint failed: ${error}`); });
const samples = captured.samples as { lane: string; strings: string[]; chars: number }[];
console.log(`captured ${samples.length} real NER envelopes\n`);

const results: Record<string, { chars: number; kept: number; dropped: number; latencies: number[]; entities: number }> = {};
for (const strategy of STRATEGIES) {
  results[strategy] = { chars: 0, kept: 0, dropped: 0, latencies: [], entities: 0 };
}

for (const sample of samples) {
  for (const strategy of STRATEGIES) {
    const compacted = compactContext({ strings: sample.strings, lane: sample.lane as 'input' | 'output' }, strategy);
    const text = compacted.strings.join('\n');
    const row = results[strategy];
    row.chars += text.length;
    row.kept += compacted.kept;
    row.dropped += compacted.dropped;
    if (!text) continue;
    // Fresh unique text each call: append a neutral suffix so the engine cache
    // cannot hide the real scan cost on repeated envelopes.
    const unique = text + '\n' + 'probe-' + crypto.randomUUID();
    const started = Date.now();
    const response = await fetch(scanUrl + '/scan', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: unique }), signal: AbortSignal.timeout(180_000),
    });
    if (!response.ok) throw new Error(`scan failed: ${response.status}`);
    const scan = await response.json() as { spans: { text: string }[] };
    row.latencies.push(Date.now() - started);
    for (const entity of ENTITIES) {
      if (sample.strings.join('\n').toLowerCase().includes(entity.toLowerCase()) &&
          scan.spans.some((span) => span.text.toLowerCase().includes(entity.toLowerCase()))) row.entities++;
    }
  }
}

const p50 = (values: number[]) => values.length
  ? values.slice().sort((a, b) => a - b)[Math.floor((values.length - 1) * 0.5)] : 0;
console.log('strategy            chars  kept  dropped   p50_ms   entities_found');
for (const strategy of STRATEGIES) {
  const row = results[strategy];
  console.log(`${strategy.padEnd(19)} ${String(row.chars).padStart(5)} ${String(row.kept).padStart(5)} ` +
    `${String(row.dropped).padStart(7)} ${String(p50(row.latencies)).padStart(8)} ${String(row.entities).padStart(15)}`);
}
