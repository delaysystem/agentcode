/**
 * Dedicated NER Worker isolate.
 *
 * Keeping the 20 MB WASM engine in its own Worker removes it from the busy
 * gateway/web isolate, so its memory and CPU budget are not shared with model
 * calls, trust RPCs and UI work. The gateway calls this via a Service Binding;
 * the HTTP route exists for local verification and non-binding environments.
 */
import { WorkerEntrypoint } from 'cloudflare:workers';
import { clearNerResultCache, onnxNer } from './onnx-ner.ts';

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
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/scan' || request.method !== 'POST') {
      return new Response(JSON.stringify({ error: 'NOT_FOUND' }), { status: 404 });
    }
    const body = await request.json() as { text?: string; skipCache?: boolean };
    if (typeof body.text !== 'string' || !body.text) {
      return new Response(JSON.stringify({ error: 'TEXT_REQUIRED' }), { status: 400 });
    }
    if (body.skipCache) clearNerResultCache();
    return new Response(JSON.stringify(scan(body.text)), {
      headers: { 'content-type': 'application/json' },
    });
  },
};
