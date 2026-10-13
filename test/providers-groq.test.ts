import { expect, test } from 'bun:test';
import { GROQ_QWEN_27B_MODEL, GroqProvider, liveProvider } from '../cli/providers.ts';

const ok = (payload: any) => ({ ok: true, status: 200, json: async () => payload });
const err = (status: number, message: string) => ({ ok: false, status, json: async () => ({ error: { message } }) });
const aiFor = (run: (req: any, opts: any) => Promise<any>) => ({ gateway: (_id: string) => ({ run }) });
const chat = (content: string, finish = 'stop') => ok({ choices: [{ message: { content }, finish_reason: finish }], usage: { prompt_tokens: 11, completion_tokens: 3 } });

test('groq routes OpenAI chat through the AI gateway with bearer auth', async () => {
  const seen: any[] = [];
  const ai = aiFor(async (req, opts) => { seen.push({ req, gatewayId: opts.gateway.id }); return chat('{"topicCandidates":[]}'); });
  const provider = new GroqProvider('gsk-test-key', GROQ_QWEN_27B_MODEL, ai as any, 'gw1');
  const result = await provider.call('infer', { text: 'hi' });
  expect(result).toEqual({ topicCandidates: [] });
  expect(provider.lastUsage).toEqual({ inputTokens: 11, outputTokens: 3 });
  expect(seen).toHaveLength(1);
  expect(seen[0].req.provider).toBe('groq');
  expect(seen[0].req.endpoint).toBe('chat/completions');
  expect(seen[0].req.headers).toEqual({ Authorization: 'Bearer gsk-test-key', 'Content-Type': 'application/json' });
  expect(seen[0].req.query.model).toBe('qwen/qwen3.8-27b');
  expect(seen[0].req.query.messages[0].role).toBe('system');
  expect(seen[0].req.query.response_format.type).toBe('json_schema');
  expect(seen[0].gatewayId).toBe('gw1');
});

test('groq maps HTTP and transport failures to GROQ codes', async () => {
  const run = (fn: (req: any, opts: any) => Promise<any>) => new GroqProvider('gsk-test-key', GROQ_QWEN_27B_MODEL, aiFor(fn) as any).call('infer', {});
  await expect(run(async () => err(429, 'Rate limit reached for model qwen/qwen3.8-27b'))).rejects.toThrow('GROQ_HTTP_429');
  await expect(run(async () => err(503, 'Service unavailable'))).rejects.toThrow('GROQ_HTTP_503');
  await expect(run(async () => err(401, 'Invalid API Key'))).rejects.toThrow('GROQ_HTTP_401_KEY_REJECTED');
  await expect(run(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); })).rejects.toThrow('GROQ_TIMEOUT');
  await expect(run(async () => { throw new Error('socket hangup'); })).rejects.toThrow('GROQ_GATEWAY_NETWORK_ERROR');
});

test('groq rejects incomplete generations and empty content', async () => {
  const run = (fn: (req: any, opts: any) => Promise<any>) => new GroqProvider('gsk-test-key', GROQ_QWEN_27B_MODEL, aiFor(fn) as any).call('infer', {});
  await expect(run(async () => chat('{"a":1', 'length'))).rejects.toThrow('GROQ_GENERATION_INCOMPLETE_LENGTH');
  await expect(run(async () => chat('   '))).rejects.toThrow('GROQ_RESPONSE_MISSING');
});

test('groq constructor guards binding, key and model', () => {
  expect(() => new GroqProvider('k', GROQ_QWEN_27B_MODEL, undefined as any)).toThrow('AI_GATEWAY_BINDING_REQUIRED');
  expect(() => new GroqProvider('', GROQ_QWEN_27B_MODEL, aiFor(async () => ({})) as any)).toThrow('GROQ_API_KEY_REQUIRED');
  expect(() => new GroqProvider('k', 'bad model!', aiFor(async () => ({})) as any)).toThrow('GROQ_MODEL_INVALID');
  expect(() => new GroqProvider('k', 'qwen/qwen3.8-27b', aiFor(async () => ({})) as any)).not.toThrow();
});

test('liveProvider selects groq by policy kind with pinned default model', () => {
  const provider = liveProvider({ provider: { kind: 'groq' } }, { GROQ_API_KEY: 'gsk-test-key', AI: aiFor(async () => ({})) as any }) as GroqProvider;
  expect(provider).toBeInstanceOf(GroqProvider);
  expect(provider.provider).toBe('cloudflare-ai-gateway/groq');
  expect(provider.model).toBe('qwen/qwen3.8-27b');
});
