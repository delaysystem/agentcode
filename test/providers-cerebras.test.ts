import { expect, test } from 'bun:test';
import { CEREBRAS_QWEN_3_8_27B_MODEL, CerebrasProvider } from '../cli/providers.ts';

const ok = (payload: any) => ({ ok: true, status: 200, json: async () => payload });
const err = (status: number, message: string) => ({ ok: false, status, json: async () => ({ error: { message } }) });
const aiFor = (run: (req: any, opts: any) => Promise<any>) => ({ gateway: (_id: string) => ({ run }) });
const chat = (content: string, finish = 'stop') => ok({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 3 } });

test('cerebras routes OpenAI chat through the AI gateway with bearer auth', async () => {
  const seen: any[] = [];
  const ai = aiFor(async (req, opts) => { seen.push({ req, gatewayId: opts.gateway.id }); return chat('{"topicCandidates":[]}'); });
  const provider = new CerebrasProvider('synthetic-cerebras', CEREBRAS_QWEN_3_8_27B_MODEL, ai as any, 'gw1');
  const result = await provider.call('infer', { text: 'hi' });
  expect(result).toEqual({ topicCandidates: [] });
  expect(provider.lastUsage).toEqual({ inputTokens: 11, outputTokens: 3 });
  expect(seen).toHaveLength(1);
  expect(seen[0].req.provider).toBe('cerebras');
  expect(seen[0].req.endpoint).toBe('chat/completions');
  expect(seen[0].req.headers).toEqual({ Authorization: 'Bearer synthetic-cerebras', 'Content-Type': 'application/json' });
  expect(seen[0].req.query.model).toBe('qwen-3.8-27b');
  expect(seen[0].req.query.messages[0].role).toBe('system');
  expect(seen[0].req.query.response_format.type).toBe('json_schema');
  expect(seen[0].gatewayId).toBe('gw1');
});

test('cerebras maps HTTP and transport failures to CEREBRAS codes', async () => {
  const run = (fn: (req: any, opts: any) => Promise<any>) => new CerebrasProvider('synthetic-cerebras', CEREBRAS_QWEN_3_8_27B_MODEL, aiFor(fn) as any).call('infer', {});
  await expect(run(async () => err(429, 'Rate limit reached for model qwen-3.8-27b'))).rejects.toThrow('CEREBRAS_HTTP_429');
  await expect(run(async () => err(412, 'Precondition failed'))).rejects.toThrow('CEREBRAS_HTTP_412');
  await expect(run(async () => err(503, 'Service unavailable'))).rejects.toThrow('CEREBRAS_HTTP_503');
  await expect(run(async () => err(401, 'Invalid API Key'))).rejects.toThrow('CEREBRAS_HTTP_401_KEY_REJECTED');
  await expect(run(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); })).rejects.toThrow('CEREBRAS_TIMEOUT');
  await expect(run(async () => { throw new Error('socket hangup'); })).rejects.toThrow('CEREBRAS_GATEWAY_NETWORK_ERROR');
});

test('cerebras rejects incomplete generations and empty content', async () => {
  const run = (fn: (req: any, opts: any) => Promise<any>) => new CerebrasProvider('synthetic-cerebras', CEREBRAS_QWEN_3_8_27B_MODEL, aiFor(fn) as any).call('infer', {});
  await expect(run(async () => chat('{"a":1', 'length'))).rejects.toThrow('CEREBRAS_GENERATION_INCOMPLETE_LENGTH');
  await expect(run(async () => chat('   '))).rejects.toThrow('CEREBRAS_RESPONSE_MISSING');
});

test('cerebras constructor guards binding, key and model', () => {
  expect(() => new CerebrasProvider('k', CEREBRAS_QWEN_3_8_27B_MODEL, undefined as any)).toThrow('AI_GATEWAY_BINDING_REQUIRED');
  expect(() => new CerebrasProvider('', CEREBRAS_QWEN_3_8_27B_MODEL, aiFor(async () => ({})) as any)).toThrow('CEREBRAS_API_KEY_REQUIRED');
  expect(() => new CerebrasProvider('k', 'bad model!', aiFor(async () => ({})) as any)).toThrow('CEREBRAS_MODEL_INVALID');
  expect(() => new CerebrasProvider('k', 'qwen-3.8-27b', aiFor(async () => ({})) as any)).not.toThrow();
  expect(new CerebrasProvider('k', CEREBRAS_QWEN_3_8_27B_MODEL, aiFor(async () => ({})) as any).provider).toBe('cloudflare-ai-gateway/cerebras');
});
