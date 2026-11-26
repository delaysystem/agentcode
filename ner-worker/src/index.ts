/**
 * Dedicated NER Worker isolate.
 *
 * Keeping the 20 MB WASM engine in its own Worker removes it from the busy
 * gateway/web isolate, so its memory and CPU budget are not shared with model
 * calls, trust RPCs and UI work. The gateway calls this via a Service Binding;
 * the HTTP route exists for local verification and non-binding environments.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { onnxNer } from './onnx-ner.ts';

const MAX_NER_HTTP_BYTES = 65_536;

type NerEnv = { NER_API_TOKEN?: string };

async function validBearer(request: Request, expected?: string): Promise<boolean> {
  if (!expected) return false;
  const token = request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
  if (!token) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
    crypto.subtle.digest('SHA-256', enc.encode(token)),
  ]);
  const l = new Uint8Array(a), r = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < l.length; i++) diff |= l[i] ^ r[i];
  return diff === 0;
}

type ScanResult = {
  spans: { text: string; type: string; start: number; end: number }[];
  needsModel: boolean;
  initCount: number;
  engineMs: number;
};

function scan(text: string): ScanResult {
  const started = Date.now();
  const result = onnxNer(text);
  return { spans: result.spans, needsModel: result.needsModel,
    initCount: result.initCount, engineMs: Date.now() - started };
}

export class NerWorker extends WorkerEntrypoint {
  scan(text: string): ScanResult {
    return scan(text);
  }
}

export default {
  async fetch(request: Request, env: NerEnv): Promise<Response> {
    if (!(await validBearer(request, env.NER_API_TOKEN))) {
      return new Response(JSON.stringify({ error: 'UNAUTHORIZED' }), {
        status: 401,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      });
    }
    const url = new URL(request.url);
    if (url.pathname !== '/scan' || request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    }
    const len = Number(request.headers.get('content-length') || 0);
    if (len > MAX_NER_HTTP_BYTES) {
      return new Response(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }), { status: 413 });
    }
    const raw = await request.text();
    if (new TextEncoder().encode(raw).byteLength > MAX_NER_HTTP_BYTES) {
      return new Response(JSON.stringify({ error: 'PAYLOAD_TOO_LARGE' }), { status: 413 });
    }
    let body: { text?: string };
    try { body = JSON.parse(raw) as { text?: string }; } catch {
      return new Response(JSON.stringify({ error: 'INVALID_JSON' }), { status: 400 });
    }
    if (typeof body.text !== 'string' || !body.text) {
      return new Response(JSON.stringify({ error: 'TEXT_REQUIRED' }), { status: 400 });
    }
    return new Response(JSON.stringify(scan(body.text)), {
      headers: {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  },
};
