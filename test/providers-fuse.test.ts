import { expect, test } from 'bun:test';
import { GEMINI_3_5_FLASH_LITE_MODEL, GoogleProvider, GroqProvider, GROQ_QWEN_27B_MODEL, WorkersAiProvider } from '../cli/providers.ts';

const fusedValue = {
  inference: { topicCandidates: [{ topicId: 't', selfScore: 0.9 }], slotOps: [], flags: { needsClarification: false, language: 'en' } },
  assessment: { needsAction: false },
  reply: 'Hello!',
};
const ok = (payload: any) => ({ ok: true, status: 200, json: async () => payload });

test('groq fuse op sends combined schema at temperature 0', async () => {
  const seen: any[] = [];
  const ai = { gateway: (_id: string) => ({ run: async (req: any, opts: any) => {
    seen.push({ req, gatewayId: opts.gateway.id });
    return ok({ choices: [{ message: { content: JSON.stringify(fusedValue) }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 20 } });
  } }) };
  const provider = new GroqProvider('gsk-test-key', GROQ_QWEN_27B_MODEL, ai as any, 'gw1');
  const result = await provider.call('fuse', { utterance: 'hello', fuseReply: { instructions: ['Be nice.'], facts: {} } });
  expect(result).toEqual(fusedValue);
  expect(seen).toHaveLength(1);
  const query = seen[0].req.query;
  expect(query.temperature).toBe(0);
  expect(query.response_format.type).toBe('json_schema');
  expect(query.response_format.json_schema.name).toBe('fuse');
  expect(query.response_format.json_schema.schema.required).toEqual(['inference', 'assessment', 'reply']);
  expect(query.messages[0].role).toBe('system');
  expect(query.messages[0].content).toContain('needsAction');
  expect(query.messages[0].content).toContain('Classify the utterance');
});

test('google fuse op requests structured JSON output', async () => {
  const seen: any[] = [];
  const ai = { gateway: (_id: string) => ({ run: async (req: any) => {
    seen.push(req);
    return ok({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(fusedValue) }] } }], usageMetadata: { promptTokenCount: 60, candidatesTokenCount: 25 } });
  } }) };
  const provider = new GoogleProvider('synthetic-key', GEMINI_3_5_FLASH_LITE_MODEL, ai as any, 'gw1');
  const result = await provider.call('fuse', { utterance: 'hello', fuseReply: { instructions: [], facts: {} } });
  expect(result).toEqual(fusedValue);
  expect(provider.lastUsage).toEqual({ inputTokens: 60, outputTokens: 25 });
  expect(seen).toHaveLength(1);
  expect(seen[0].query.generationConfig.responseMimeType).toBe('application/json');
  expect(seen[0].query.generationConfig.temperature).toBe(0);
  expect(seen[0].query.systemInstruction.parts[0].text).toContain('Required JSON response schema');
});

test('workers-ai fuse op passes the combined schema through', async () => {
  const seen: any[] = [];
  const ai = { run: async (model: string, body: any) => {
    seen.push({ model, body });
    return { response: JSON.stringify(fusedValue) };
  } };
  const provider = new WorkersAiProvider(ai as any);
  const result = await provider.call('fuse', { utterance: 'hello', fuseReply: { instructions: [], facts: {} } });
  expect(result).toEqual(fusedValue);
  expect(seen).toHaveLength(1);
  expect(seen[0].body.temperature).toBe(0);
  expect(seen[0].body.response_format.json_schema.name).toBe('fuse');
  expect(seen[0].body.response_format.json_schema.schema.required).toEqual(['inference', 'assessment', 'reply']);
});

test('fuse responses must parse as JSON like other ops', async () => {
  const ai = { run: async () => ({ response: 'not json{{' }) };
  const provider = new WorkersAiProvider(ai as any);
  await expect(provider.call('fuse', {})).rejects.toThrow('REASONING_JSON_INVALID');
});
