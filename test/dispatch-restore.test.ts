import { expect, test } from 'bun:test';
import { Runtime } from '../cli/runtime.ts';
import { hash } from '../cli/common.ts';

// dispatchAction must restore PII-masked model args before binding: tools
// cannot resolve synthetic substitutes, and validateArguments restores only
// its own non-mutating copy.
function runtimeFor(integrations: any) {
  const content: any = {
    engine: 'agentforce', irVersion: '2', celEngine: 'test-cel', parsedSource: {},
    policy: {
      simulationOnly: true, synthetic: true, actionMode: 'console', executionMode: 'local-live',
      salesforceApiVersion: '67.0', variables: {},
      actions: {
        AuthAction: { role: 'auth' },
        Lookup: {
          class: 'C', gate: 'true', target: 'flow://x', description: 'lookup',
          assurance: { auth: 'authed', owner: 'owned' },
          inputs: { recordId: { type: 'string', required: true } },
          bindings: { recordId: { model: true } },
          outputs: {}, writes: {},
        },
      },
      topics: [], subagents: [],
    },
  };
  const cel: any = {
    version: 'test-cel',
    evaluate: async () => ({ celOutcome: 'TRUE', durationUs: 0 }),
    value: async () => ({}), compile: async () => ({}),
  };
  const store: any = { version: async () => 1, save: async () => {} };
  const provider: any = { provider: 'scripted', model: 'test-model', lastUsage: null, lastExchange: null, call: async () => ({}) };
  const runtime = new Runtime(
    { ...content, bundleHash: hash(content) } as any, cel, store, provider,
    { mode: 'local-live', actionMode: 'console' } as any, undefined, undefined, integrations,
  );
  (runtime as any).reset();
  return runtime as any;
}

const sessionFor = () => ({
  tenant: 't', id: 's', subject: 'x', channel: 'c', version: 1, turn: 1,
  variables: { authed: true, owned: true }, provenance: { authed: { writer: 'AuthAction' }, owned: { writer: 'Lookup' } },
  history: [], trace: [], working: {}, timeZone: 'UTC',
});

test('dispatch binds restored values, not model synthetics', async () => {
  const rt = runtimeFor({ restore: (_s: any, v: any) => ({ ...v, recordId: '003REAL000000001' }), moderate: async () => {} });
  const action = rt.action('Lookup');
  const invocation = await rt.dispatchAction(sessionFor(), 'owner', action, { recordId: 'Organization deadbeef00000000' }, false, []);
  expect(invocation.arguments).toEqual({ recordId: '003REAL000000001' });
});

test('dispatch without integrations binds model args verbatim', async () => {
  const rt = runtimeFor(undefined);
  const action = rt.action('Lookup');
  const invocation = await rt.dispatchAction(sessionFor(), 'owner', action, { recordId: '003REAL000000001' }, false, []);
  expect(invocation.arguments).toEqual({ recordId: '003REAL000000001' });
});
