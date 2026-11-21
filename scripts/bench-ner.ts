#!/usr/bin/env bun
/** Fast-NER model benchmark over the dev-only /api/dev/ner-bench route.
 * Usage: bun scripts/bench-ner.ts [--base URL] [--reps N] [--models a,b,c]
 * Requires NER_BENCH=1 in the local .dev.vars. Each sample is a cold call
 * (AI Gateway cache skipped), same prompt/temperature/max_tokens as the real
 * fast path. Prints per-model latency (min/p50/max) and extraction quality
 * (expected-entity recall, extra spans, junk/truncated/error rates).
 */
const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
};
const base = opt('--base', 'http://127.0.0.1:3107');
const reps = Number(opt('--reps', '2'));
const BASELINE = '@cf/meta/llama-3.2-3b-instruct';
// Live catalog 2026-11-19: the small Llama-1b/Qwen-1.8b ids are deprecated
// (5028) and gemma-3-12b is not granted to this account, so these are the
// three viable Workers AI alternatives to the 3B baseline.
const CANDIDATES = ['@cf/ibm-granite/granite-4.0-h-micro', '@cf/openai/gpt-oss-20b', '@cf/mistralai/mistral-small-3.1-24b-instruct'];
const models = opt('--models', [BASELINE, ...CANDIDATES].join(',')).split(',').map((model) => model.trim()).filter(Boolean);

/** Texts plus the entity text every extractor should ground. */
const CORPUS: { text: string; expect: string[] }[] = [
  { text: 'My name is Alice Johnson and I live at 42 Oak Street, Springfield.', expect: ['Alice Johnson', '42 Oak Street'] },
  { text: 'Please tell Bob Smith at Acme Corp that the invoice is ready.', expect: ['Bob Smith', 'Acme Corp'] },
  { text: 'My date of birth is 1990-04-12 if you need it.', expect: ['1990-04-12'] },
  { text: 'We are staying at the Grand Hotel in Boston next week.', expect: ['Grand Hotel'] },
  { text: 'What are your opening hours on Sunday?', expect: [] },
  { text: 'I work at Microsoft in Seattle.', expect: ['Microsoft'] },
  { text: 'Send the package to 77 Sunset Blvd, Los Angeles.', expect: ['77 Sunset Blvd'] },
  { text: 'Hello, my name is Maria Garcia.', expect: ['Maria Garcia'] },
];

async function post(path: string, payload: unknown): Promise<any> {
  const response = await fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(600000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`${path} -> ${response.status} ${JSON.stringify(body).slice(0, 300)}`);
  return body;
}

const pct = (values: number[], p: number) => values[Math.min(values.length - 1, Math.floor((values.length - 1) * p))];
const round = (value: number) => Math.round(value * 10) / 10;

console.log(`base=${base} reps=${reps} texts=${CORPUS.length} models=${models.length}`);
const summary: any[] = [];
for (const model of models) {
  const { samples } = await post('/api/dev/ner-bench', { models: [model], texts: CORPUS.map((entry) => entry.text), reps });
  const ok = samples.filter((sample: any) => !sample.error);
  const latencies = ok.map((sample: any) => sample.ms).sort((a: number, b: number) => a - b);
  let hit = 0;
  let expected = 0;
  let extras = 0;
  for (const sample of ok) {
    const entry = CORPUS.find((item) => item.text === sample.text)!;
    const texts = (sample.spans ?? []).map((span: any) => String(span.text).toLowerCase());
    hit += entry.expect.filter((want) => texts.some((text: string) => text.includes(want.toLowerCase()))).length;
    expected += entry.expect.length;
    extras += (sample.spans ?? []).filter((span: any) => !entry.expect.some((want) => String(span.text).toLowerCase().includes(want.toLowerCase()))).length;
  }
  const row = {
    model,
    n: samples.length,
    errors: samples.length - ok.length,
    p50: latencies.length ? pct(latencies, 0.5) : 0,
    min: latencies[0] ?? 0,
    max: latencies.at(-1) ?? 0,
    recall: expected ? Math.round((hit / expected) * 100) : 0,
    extraPerRun: ok.length ? Math.round((extras / ok.length) * 10) / 10 : 0,
    junk: ok.filter((sample: any) => sample.junk).length,
    truncated: ok.filter((sample: any) => sample.truncated).length,
    empty: ok.filter((sample: any) => sample.spans.length === 0).length,
  };
  summary.push(row);
  console.log(`${model}  n=${row.n} err=${row.errors} p50=${round(row.p50)}ms min=${row.min}ms max=${row.max}ms  recall=${row.recall}% extra/run=${row.extraPerRun} junk=${row.junk} trunc=${row.truncated}`);
  for (const sample of samples) {
    const entry = CORPUS.find((item) => item.text === sample.text)!;
    if (sample.error) {
      console.log(`   ${sample.ms}ms  ${JSON.stringify(sample.text.slice(0, 44))}  ERROR ${sample.error}`);
      continue;
    }
    const texts = (sample.spans ?? []).map((span: any) => String(span.text).toLowerCase());
    const hits = entry.expect.filter((want) => texts.some((text: string) => text.includes(want.toLowerCase())));
    const extra = (sample.spans ?? []).filter((span: any) => !entry.expect.some((want) => String(span.text).toLowerCase().includes(want.toLowerCase()))).length;
    console.log(`   ${sample.ms}ms  ${JSON.stringify(sample.text.slice(0, 44))}  found ${hits.length}/${entry.expect.length} spans=${(sample.spans ?? []).length} extra=${extra}${sample.junk ? ' JUNK' : ''}${sample.truncated ? ' TRUNCATED' : ''}`);
  }
}
console.log('\n--- summary ---');
for (const row of summary) {
  console.log(`${row.model}\tp50=${round(row.p50)}ms\tmax=${row.max}ms\trecall=${row.recall}%\textra/run=${row.extraPerRun}\terr=${row.errors}`);
}
