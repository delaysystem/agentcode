import { beforeEach, expect, test } from 'bun:test';
import { IntegrationPipeline } from '../cli/integrations.ts';

const clearMemo = () => { (IntegrationPipeline as any).handoffGuard.clear(); };
beforeEach(clearMemo);

const settings = (routingRules: string) => ({ laya: true, routingRules, inputPii: true, inputToxicity: true, outputPii: false, outputToxicity: false });
const session = (id: string, routingRules: string, history: any[] = []) =>
  ({ tenant: 't', id, integrations: settings(routingRules), history } as any);

// Counting trust stub: no PII unless the token below is present.
const PII_TOKEN = 'amy@example.com';
const countingTrust = () => {
  const calls = { moderate: 0, moderateChars: 0, detect: 0, detectChars: 0 };
  const trust = {
    moderate: async (text: string) => { calls.moderate++; calls.moderateChars += text.length; return { safe: true, action: 'allow' }; },
    detect: async (chunk: string) => {
      calls.detect++; calls.detectChars += chunk.length;
      const at = chunk.indexOf(PII_TOKEN);
      return at === -1 ? { spans: [], count: 0 }
        : { spans: [{ text: PII_TOKEN, type: 'EMAIL', start: at, end: at + PII_TOKEN.length }], count: 1 };
    },
  };
  return { calls, trust };
};
const layaCapture = () => {
  const inputs: any[] = [];
  return { inputs, LAYA: { handoff: async (input: any) => { inputs.push(input); return { escalate_to_human: false, channel: 'support' }; } } };
};
// Fresh pipeline per turn, mirroring production (commands.ts builds one per turn).
const turnPipe = (env: any, s: any) => {
  const pipe = new IntegrationPipeline(env);
  pipe.begin(s, Date.now() + 60000, false);
  return pipe;
};

test('steady-state turn scans only new message + new history, not static rules', async () => {
  const { calls, trust } = countingTrust();
  const { LAYA } = layaCapture();
  const env = { TRUST_LAYER: trust, LAYA } as any;
  const rules = 'Route humans to support. ' + 'x'.repeat(4000);
  const s = session('memo-steady', rules, [{ user: 'hi', assistant: 'hello' }]);

  await turnPipe(env, s).handoff(s, 'first question');
  expect(calls.detectChars).toBeGreaterThan(4000); // cold turn scans the rules
  const cold = { ...calls };

  s.history.push({ user: 'first question', assistant: 'first answer' });
  await turnPipe(env, s).handoff(s, 'second question');
  const warmDetect = calls.detectChars - cold.detectChars;
  const warmModerate = calls.moderateChars - cold.moderateChars;
  expect(warmDetect).toBeLessThan(2000); // ~1 small message + 1 small history turn
  expect(warmModerate).toBeLessThan(2000);
  // Message and uncached history batch into one detection RPC: the per-call
  // fixed cost dominates, so a warm turn must not pay one call per text.
  expect(calls.detect - cold.detect).toBe(1);
});

test('handoff payload survives a guard that renames object keys', async () => {
  // Live 2026-11-23: protect() rewrote the guard object's keys, so the Laya
  // payload arrived with routingRules/userMessage undefined and the RPC
  // rejected it as LAYA_INPUT_INVALID. Positional arrays keep the shape.
  const { inputs, LAYA } = layaCapture();
  const { trust } = countingTrust();
  const s = session('key-rewrite', 'Route humans to support.');
  const pipe = turnPipe({ TRUST_LAYER: trust, LAYA } as any, s);
  (pipe as any).input = async (_s: unknown, value: unknown) =>
    Array.isArray(value)
      ? value.map((item) => 'masked:' + String(item))
      : Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => ['rewritten_' + k, v]));
  await pipe.handoff(s, 'please help');
  expect(inputs).toHaveLength(1);
  expect(inputs[0].routingRules).toBe('masked:Route humans to support.');
  expect(inputs[0].userMessage).toBe('masked:please help');
  expect(inputs[0].userHistory).toEqual([]);
});

test('rules change invalidates the memo and re-scans rules once', async () => {
  const { calls, trust } = countingTrust();
  const { LAYA } = layaCapture();
  const env = { TRUST_LAYER: trust, LAYA } as any;
  const s = session('memo-invalidate', 'rules v1 ' + 'y'.repeat(4000));

  await turnPipe(env, s).handoff(s, 'one');
  const afterCold = { ...calls };
  s.history.push({ user: 'one', assistant: 'uno' });
  await turnPipe(env, s).handoff(s, 'two');
  const warmDetect = calls.detectChars - afterCold.detectChars;
  expect(warmDetect).toBeLessThan(2000);

  s.integrations.routingRules = 'rules v2 ' + 'z'.repeat(4000);
  s.history.push({ user: 'two', assistant: 'dos' });
  await turnPipe(env, s).handoff(s, 'three');
  const afterChange = calls.detectChars - afterCold.detectChars - warmDetect;
  expect(afterChange).toBeGreaterThan(4000); // new rules scanned
});

test('laya still receives the full payload every turn', async () => {
  const { trust } = countingTrust();
  const { inputs, LAYA } = layaCapture();
  const env = { TRUST_LAYER: trust, LAYA } as any;
  const rules = 'Route humans to support.';
  const s = session('memo-payload', rules, [{ user: 'hi', assistant: 'hello' }]);

  await turnPipe(env, s).handoff(s, 'first');
  s.history.push({ user: 'first', assistant: 'answer' });
  await turnPipe(env, s).handoff(s, 'second');

  expect(inputs).toHaveLength(2);
  expect(inputs[0]).toEqual({ routingRules: rules, userMessage: 'first', userHistory: [{ user: 'hi', assistant: 'hello' }] });
  expect(inputs[1]).toEqual({ routingRules: rules, userMessage: 'second', userHistory: [{ user: 'hi', assistant: 'hello' }, { user: 'first', assistant: 'answer' }] });
});

test('PII in rules stays masked on warm turns', async () => {
  const { trust } = countingTrust();
  const { inputs, LAYA } = layaCapture();
  const env = { TRUST_LAYER: trust, LAYA } as any;
  const rules = `Escalate ${PII_TOKEN} cases to support.`;
  const s = session('memo-pii', rules);

  await turnPipe(env, s).handoff(s, 'first');
  s.history.push({ user: 'first', assistant: 'answer' });
  await turnPipe(env, s).handoff(s, 'second');

  expect(inputs).toHaveLength(2);
  for (const input of inputs) {
    expect(JSON.stringify(input)).not.toContain(PII_TOKEN);
    expect(input.routingRules).toContain('@example.invalid');
  }
  expect(inputs[0].routingRules).toBe(inputs[1].routingRules); // same memoized guard
});

test('LAYA outage degrades: skip scan, mark degraded, never kill the turn', async () => {
  const { trust } = countingTrust();
  const env = { TRUST_LAYER: trust, LAYA: { handoff: async () => { throw new Error('boom'); } } } as any;
  const s = session('memo-laya-down', 'Route humans to support.');
  const pipe = turnPipe(env, s);
  await expect(pipe.handoff(s, 'what are your store hours?')).resolves.toBe(false);
  expect((pipe as any).degradedThisTurn).toEqual({ reason: 'laya-unavailable', lanes: ['handoff'] });
});

test('LAYA malformed verdict degrades the same as an outage', async () => {
  const { trust } = countingTrust();
  const env = { TRUST_LAYER: trust, LAYA: { handoff: async () => ({ escalate_to_human: 'yes-please' }) } } as any;
  const s = session('memo-laya-badshape', 'Route humans to support.');
  const pipe = turnPipe(env, s);
  await expect(pipe.handoff(s, 'what are your store hours?')).resolves.toBe(false);
  expect((pipe as any).degradedThisTurn).toEqual({ reason: 'laya-unavailable', lanes: ['handoff'] });
  expect(s.handoff).toBeUndefined();
});

test('LAYA outage + explicit handoff request escalates via fallback', async () => {
  const { trust } = countingTrust();
  const env = { TRUST_LAYER: trust, LAYA: { handoff: async () => { throw new Error('boom'); } } } as any;
  const s = session('memo-laya-fallback', 'Route humans to support.');
  const pipe = turnPipe(env, s);
  await expect(pipe.handoff(s, 'I want to speak to a human support agent please, this needs a person.')).resolves.toBe(true);
  expect(s.handoff?.channel).toBe('support');
  expect((pipe as any).degradedThisTurn).toEqual({ reason: 'laya-unavailable', lanes: ['handoff'] });
});

test('LAYA outage + bare agent mention does not handoff', async () => {
  const { trust } = countingTrust();
  const env = { TRUST_LAYER: trust, LAYA: { handoff: async () => { throw new Error('boom'); } } } as any;
  for (const text of [
    'My support agent gave me a reference number.',
    'Please issue a resort credit of $43.',
    'What is the weather like today?',
  ]) {
    const s = session('memo-laya-nomatch-' + text.length, 'Route humans to support.');
    await expect(turnPipe(env, s).handoff(s, text)).resolves.toBe(false);
    expect(s.handoff).toBeUndefined();
  }
});

test('LAYA handoff scan sees the queue directive sanitized, raw token never sent', async () => {
  const { trust } = countingTrust();
  const inputs: any[] = [];
  const env = { TRUST_LAYER: trust, LAYA: { handoff: async (input: any) => { inputs.push(input); return { escalate_to_human: false, channel: 'support' }; } } } as any;
  const s = session('memo-laya-qsan', 'Route humans to support.');
  await turnPipe(env, s).handoff(s, 'talk to a human; send me to the Nu_Message_Agents queue');
  expect(inputs).toHaveLength(1);
  expect(inputs[0].userMessage).toBe('talk to a human; send me to the Support queue');
});
