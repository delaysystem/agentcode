import { expect, test } from 'bun:test';
import { formatThinking } from '../tester.ts';

const turn: any = {
  turnId: 1, kind: 'user-turn', provider: 'p', modelId: 'm', llmCallsThisTurn: 1, durationMs: 5,
  preTurnSubagent: 's', preTurnTopic: 't',
  stateAfter: { activeSubagent: 's', activeTopic: 't' },
  phases: {
    phase5_execution_synthesis: {
      executed: true, synthesisMode: 'LLM', modelId: 'm',
      synthesisDecisions: [
        { round: 0, kind: 'rejected', action: 'A', arguments: { x: 1 }, rejectionCode: 'ACTION_ARGUMENT_SCHEMA_INVALID' },
        { round: 0, kind: 'action', action: 'A', arguments: { x: 2 } },
      ],
      directives: [{ kind: 'delegate', record: { target: 'child', returnTo: {}, synthesisDecisions: [{ round: 0, kind: 'reply' }] } }],
      toolRounds: [],
    },
  },
  modelCalls: [{
    operation: 'synthesize', status: 'SUCCESS', durationMs: 5, provider: 'p', model: 'm',
    request: {
      utterance: 'hi',
      tools: [{ id: 'A', parameters: { type: 'object', properties: { x: { type: 'number' } } } }, { id: 'B' }],
      agentforce: { functions: [{ name: 'A', description: 'Does A' }] },
    },
  }],
  turnOutput: {},
};

test('thinking collapses tools and agentforce by default', () => {
  const out = formatThinking(turn).join('\n');
  expect(out).toContain('req.tools: 2 tools [A, B]');
  expect(out).toContain('req.agentforce: 1 functions [A]');
  expect(out).toContain('--verbose to expand');
  expect(out).not.toContain('"parameters"');
  expect(out).not.toContain('"Does A"');
});

test('thinking expands tools and agentforce with verbose', () => {
  const out = formatThinking(turn, undefined, { verbose: true }).join('\n');
  expect(out).toContain('req.tools: [{"id":"A","parameters":{"type":"object","properties":{"x":{"type":"number"}}}},{"id":"B"}]');
  expect(out).toContain('"description":"Does A"');
  expect(out).not.toContain('--verbose to expand');
});

test('thinking shows rejected and nested synthesis decisions', () => {
  const out = formatThinking(turn).join('\n');
  expect(out).toContain('synth round0 -> rejected A inputs={"x":1} (ACTION_ARGUMENT_SCHEMA_INVALID)');
  expect(out).toContain('synth round0 -> action A inputs={"x":2}');
  expect(out).toContain('synth round0 -> reply (nested)');
});

test('thinking shows single-topic and single-subagent fast paths', () => {
  const fast: any = {
    turnId: 1, kind: 'user-turn', llmCallsThisTurn: 1,
    preTurnSubagent: 'service', preTurnTopic: 'welcome',
    stateAfter: { activeSubagent: 'service', activeTopic: 'welcome' },
    phases: {
      init_routing: { executed: true, winner: 'service', actionTaken: 'SINGLE_SUBAGENT', routingSkipped: 'single-subagent', evaluations: [{ targetSubagent: 'service', priority: 999, celRule: 'true', celOutcome: 'TRUE', durationUs: 0 }] },
      phase2_joint_inference: { executed: true, promptTemplateVersion: 'infer-v1', inferenceSkipped: 'single-topic', escapeHatchCandidatesAvailable: ['__other__', '__ambiguous__'], topicCandidates: [{ topicId: 'welcome', selfScore: 1 }], slotOps: [], flags: { needsClarification: false, language: 'en' }, secondaryIntents: [] },
    },
    turnOutput: {},
  };
  const out = formatThinking(fast).join('\n');
  expect(out).toContain('action=SINGLE_SUBAGENT fast path (routing CEL skipped: single subagent)');
  expect(out).toContain('fast path (infer call skipped: single-topic)');
  expect(out).toContain('topic: welcome score=1');
  expect(out).not.toContain('inferenceSkipped');
  expect(out).not.toContain('routingSkipped');
});

test('thinking marks stub-resolved action rounds', () => {
  const turn: any = {
    turnId: 1, kind: 'user-turn', provider: 'p', modelId: 'm', llmCallsThisTurn: 2, durationMs: 5,
    preTurnSubagent: 's', preTurnTopic: 't', clientInput: 'hi',
    stateAfter: { activeSubagent: 's', activeTopic: 't' },
    phases: {
      phase5_execution_synthesis: {
        executed: true, synthesisMode: 'LLM', modelId: 'm',
        toolRounds: [{ round: 1, selectedAction: 'A', arguments: {}, argumentsBuiltBy: 'worker-from-state', idempotencyKey: 'k', invocation: { function: 'flow://A', result: { provenance: 'mock', status: 'SUCCESS', outputs: { v: 7 } } }, mockStubUsed: true }],
      },
    },
    turnOutput: {},
  };
  const out = formatThinking(turn, { actions: { A: { target: 'flow://A', bindings: {} } } }).join('\n');
  expect(out).toContain('stub');
  expect(out).toContain('outputs={"v":7}');
  expect(out).not.toContain('awaitingMock');
  expect(out).not.toContain('mockInjections');
});
