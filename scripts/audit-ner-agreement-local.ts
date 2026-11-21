#!/usr/bin/env bun
/** Compare ONNX NER against a LOCAL llama.cpp model - no remote AI credits.
 *
 * Usage: NER_SCAN_URL=<ner-worker> LLAMA_URL=<llama.cpp> bun scripts/audit-ner-agreement-local.ts
 *
 * Uses the same PII extraction prompt as the Workers AI path so the comparison
 * is apples-to-apples, but the reference model runs locally via llama.cpp.
 * Prints per-case span differences and an overall agreement figure.
 */
import { TRUST_FAST_NER_PROMPT } from '../cli/integrations.ts';

const scanUrl = process.env.NER_SCAN_URL ?? 'http://127.0.0.1:8898';
const llamaUrl = process.env.LLAMA_URL ?? 'http://127.0.0.1:8090';
const CORPUS = [
  'My name is Alice Johnson and I live at 42 Oak Street, Springfield.',
  'Please tell Bob Smith at Acme Corp that the invoice is ready.',
  'My date of birth is 1990-04-12 if you need it.',
  'We are staying at the Grand Hotel in Boston next week.',
  'What are your opening hours on Sunday?',
  'I work at Microsoft in Seattle.',
  'Send the package to 77 Sunset Blvd, Los Angeles.',
  'Hello, my name is Maria Garcia.',
];

async function llamaExtract(text: string): Promise<{ text: string; type: string }[]> {
  const response = await fetch(llamaUrl + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      messages: [
        { role: 'system', content: TRUST_FAST_NER_PROMPT },
        { role: 'user', content: text },
      ],
      temperature: 0, max_tokens: 256, stream: false,
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`llama -> ${response.status}`);
  const body = await response.json() as { choices?: { message?: { content?: string } }[] };
  const content = body.choices?.[0]?.message?.content ?? '';
  const match = content.match(/\[[\s\S]*\]/);
  if (!match) return [];
  try {
    const parsed = JSON.parse(match[0]) as { text: string; type: string }[];
    return parsed.filter((item) => item && typeof item.text === 'string' && typeof item.type === 'string');
  } catch { return []; }
}

let totalLocal = 0;
let totalLlama = 0;
let agreed = 0;
const details: Record<string, unknown>[] = [];
for (const text of CORPUS) {
  const scan = await fetch(scanUrl + '/scan', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text }), signal: AbortSignal.timeout(120_000),
  }).then((response) => response.json()) as { spans: { text: string; type: string }[] };
  const llama = await llamaExtract(text);
  const key = (span: { text: string; type: string }) => span.text.toLowerCase() + '\u0000' + span.type;
  const localKeys = new Set(scan.spans.map(key));
  const llamaKeys = new Set(llama.map(key));
  const common = [...llamaKeys].filter((item) => localKeys.has(item)).length;
  agreed += common;
  totalLocal += scan.spans.length;
  totalLlama += llama.length;
  details.push({
    text: text.slice(0, 45),
    local: scan.spans.map((span) => `${span.type}:${span.text}`),
    llama: llama.map((span) => `${span.type}:${span.text}`),
    onlyLlama: [...llamaKeys].filter((item) => !localKeys.has(item)).map((item) => item.replace('\u0000', ':')),
    onlyLocal: [...localKeys].filter((item) => !llamaKeys.has(item)).map((item) => item.replace('\u0000', ':')),
  });
}
const agreement = totalLlama ? Number((agreed / totalLlama).toFixed(3)) : 0;
console.log(JSON.stringify({ agreement, totalLocal, totalLlama, agreed, details }, null, 2));
