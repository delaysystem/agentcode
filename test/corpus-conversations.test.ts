// Thirteen real corpus agents: ingestion fidelity + scripted conversations + ledger proof + replay determinism.
// Fixture policies/contexts/registries/messages are generated from the REAL sources by /tmp/corpus-gen
// (throwaway scaffolding); the corpus sources themselves are read live from the repo, never copied.
// Legacy metadata maps are curated per spec so every reference resolves uniquely.
import { expect, test, beforeAll, afterAll } from 'bun:test';
import { mkdtemp } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { Harness, read } from '../launcher.ts';

process.env.AGENTCODE_STATE_KEY = randomBytes(32).toString('hex');
const root = resolve(import.meta.dir, '../..'), dir = resolve(import.meta.dir, 'fixtures/corpus');
const tenant = 'synthetic-corpus-tenant';
let harness: Harness;
beforeAll(async () => { harness = await new Harness().start(await mkdtemp(join(tmpdir(), 'agentcode-corpus-'))); }, 120000);
afterAll(async () => { await harness?.close(); }, 15000);

export const SPECS: any[] = [
  { id: 'helloworld', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/HelloWorld/HelloWorld.agent', agents: ['agent_router', 'greeting'], terminal: { message_counter: 1 }, turns: 1 },
  { id: 'variable-survey', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/VariableManagement/VariableManagement.agent', agents: ['agent_router', 'collect_information'], terminal: { user_name: 'Bea', age: 34, interests: 'sailing and pottery', survey_completed: false, message_counter: 2 }, turns: 2 },
  { id: 'instruction-refs', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/InstructionActionReferences/InstructionActionReferences.agent', agents: ['agent_router', 'case_management'], targets: { create_case: 'flow://CreateCase' }, terminal: { next_open_time: '', message_counter: 2 }, turns: 2 },
  { id: 'template-exprs', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/TemplateExpressions/TemplateExpressions.agent', agents: ['agent_router', 'shopping_assistant'], targets: { add_to_cart: 'flow://AddToCart', get_recommendations: 'flow://GetRecommendations' }, terminal: { customer_name: 'Cleo', product_name: 'hiking boots', budget: 200, cart_total: 150, cart_items: [], message_counter: 2 }, turns: 2 },
  { id: 'after-events', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/AfterReasoning/AfterReasoning.agent', agents: ['agent_router', 'conversation'], targets: { get_timestamp: 'flow://GetCurrentTimestamp', log_event: 'flow://LogEvent' }, terminal: { turn_count: 2, session_start_time: '2026-01-01T00:00:00.000Z', message_counter: 2 }, turns: 2 },
  { id: 'safety-guard', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/SafetyAndGuardrails/SafetyAndGuardrails.agent', agents: ['agent_router', 'data_management'], targets: { check_dependencies: 'flow://CheckDependencies', delete_record: 'flow://DeleteRecord' }, terminal: { record_id: 'REC-100', user_confirmed_deletion: true, dependency_count: 0, delete_succeeded: true, delete_state: 'delete_ran', message_counter: 2 }, turns: 2, check: 'safety-conditions' },
  { id: 'opengate-router', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/OpenGateRouter/OpenGateRouter.agent', agents: ['agent_router', 'customer_authentication', 'product_return', 'return_confirmation', 'general_help'], targets: { check_authentication: 'flow://CheckCustomerAuthentication', process_return: 'flow://ProcessProductReturn' }, terminal: { order_id: 'ORD-555', return_reason: 'arrived damaged', open_gate: '', message_counter: 2 }, turns: 2, subagents: ['agent_router', 'customer_authentication', 'product_return', 'return_confirmation', 'general_help'], check: 'router-transitions' },
  { id: 'skills-gap-email', kind: 'legacy', terminal: { study_topic: 'Salesforce Admin', recipient_email: 'alex@example.com', message_counter: 2 }, turns: 2, toolCalls: [{ turn: 1, action: 'Send_Skills_Gap_Study_Pack_Email' }] }, // plugin wires no functions: email contracts transcribed from the real (dangling) function schemas
  { id: 'customer-service', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/CustomerServiceAgent/CustomerServiceAgent.agent', agents: ['agent_router', 'triage', 'resolution'], targets: { fetch_customer: 'flow://FetchCustomer', classify_issue: 'apex://IssueClassifier', search_knowledge_base: 'flow://SearchKnowledgeBase', create_case: 'flow://CreateCase', escalate_case: 'flow://EscalateCase' }, terminal: { customer_id: 'C-7788', customer_name: 'Dana', customer_tier: 'standard', issue_description: 'wrong charge', issue_type: 'billing', issue_priority: 'high', kb_article_found: true, kb_article_content: 'To dispute a charge, open the billing portal.', kb_search_complete: true, message_counter: 2 }, turns: 2 }, // exercises the access-block schema acceptance + native triage tool chain
  { id: 'conditional-logic', kind: 'agent', file: '/agents-example-1/01-agent-script/agent-script-recipes/ConditionalLogicPatterns/ConditionalLogicPatterns.agent', agents: ['agent_router', 'loan_evaluation'], targets: { calculate_debt_ratio: 'flow://CalculateDebtRatio' }, terminal: { applicant_name: 'Nadia', credit_score: 720, annual_income: 90000, loan_amount: 20000, approval_status: 'approved', interest_rate: 650, message_counter: 2 }, turns: 2, check: 'ternary-cel' }, // interest_rate stored scaled (6.5 at scale 2); ternary renders the status line
  { id: 'basic-agent', kind: 'agent', file: '/agents-example-1/01-agent-script/migration-toolkit/Basic_Agent/Basic_Agent.agent', agents: ['topic_selector', 'Order_Management', 'escalation', 'off_topic', 'ambiguous_question'], targets: { lookup_order: 'flow://lookup_order', lookup_current_order: 'flow://lookup_current_order', create_return: 'flow://create_return', Get_Loyalty_Tier: 'flow://get_loyalty_tier', Inform_Merchant: 'flow://inform_merchant', Create_Case: 'flow://create_case' }, terminal: { order_is_current: true, order_summary: '2 items arriving Friday', message_counter: 2 }, turns: 2, check: 'topic-transitions' }, // legacy topic blocks lower to subagents; linked vars bind from context (native path records calls, not toolRounds)
  { id: 'coolagent', kind: 'legacy', actionCount: 17, terminal: { message_counter: 1 }, turns: 1 }, // 26 embedded actions merge to 17 unique bare names (same-target dupes)
  { id: 'data360-segments', kind: 'legacy', actionCount: 21, schemes: ['standard'], terminal: { message_counter: 1 }, turns: 1 },
];
const norm = (v: any) => JSON.stringify(v).replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, 'T').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, 'U').replace(/"duration[MU]s":\d+/g, '"duration":0').replace(/sha256:[0-9a-f]{64}/g, 'sha256:HASH');

for (const spec of SPECS) {
  test(`corpus conversation: ${spec.id}`, async () => {
    const fx = (n: string) => read(join(dir, spec.id, n + '.json'));
    const policy = await fx('policy'), context = await fx('context'), actions = await fx('actions'), messages = await fx('messages');
    const metadataRoot = '/corpus/' + spec.id;
    let source: string, metadata: any;
    if (spec.kind === 'agent') {
      source = metadataRoot + '/source.agent';
      metadata = { [source]: readFileSync(join(root, 'agentcode' + spec.file), 'utf8') };
    } else {
      const meta = await fx('meta');
      source = meta.sourceKey; metadata = {};
      for (const [k, v] of Object.entries<string>(meta.files as any)) metadata[k] = readFileSync(v.startsWith('/') ? join(root, 'agentcode' + v) : join(dir, spec.id, v), 'utf8');
    }
    const compiled = await harness.command('compile', { source, metadataRoot, metadata, policy });
    if (!compiled.bundle) throw new Error(spec.id + ' ' + JSON.stringify(compiled.diagnostics));
    expect(compiled.diagnostics.filter((d: any) => d.severity !== 'warning')).toEqual([]);
    const bundle = compiled.bundle;
    for (const [action, target] of Object.entries<string>(spec.targets ?? {})) expect(bundle.policy.actions[action].sourceContract.target).toBe(target);
    if (spec.actionCount) expect(Object.keys(bundle.policy.actions).length).toBe(spec.actionCount);
    if (spec.schemes) for (const s of spec.schemes) expect(Object.values<any>(bundle.policy.actions).some((a) => a.target.startsWith(s + '://'))).toBe(true);
    if (spec.agents) for (const a of spec.agents) expect(bundle.nativeProgram.agents[a]).toBeTruthy();
    if (spec.subagents) expect(bundle.policy.subagents.map((s: any) => s.id).sort()).toEqual([...spec.subagents].sort());
    if (spec.check === 'safety-conditions') {
      const tools = bundle.nativeProgram.agents.data_management.tools;
      for (const id of ['check_dependencies', 'delete_record']) {
        const t = tools.find((x: any) => x.id === id);
        expect(t).toBeTruthy(); expect(t.condition?.cel).toContain('delete_state');
      }
    }
    if (spec.check === 'ternary-cel') {
      const deep = (steps: any[]): any[] => steps.flatMap((s: any) => [s, ...deep(s.steps ?? []), ...deep(s.otherwise ?? [])]);
      const cels = deep(bundle.nativeProgram.agents.loan_evaluation.instructions).filter((s: any) => s.kind === 'text').flatMap((s: any) => s.parts.filter((p: any) => p.expression).map((p: any) => p.expression.cel));
      expect(cels).toContain('((variables.approval_status != "") ? variables.approval_status : "Pending evaluation")');
    }
    if (spec.check === 'topic-transitions') {
      const targets = bundle.nativeProgram.agents.topic_selector.tools.filter((t: any) => t.kind === 'transition').map((t: any) => t.target).sort();
      expect(targets).toEqual(['Order_Management', 'ambiguous_question', 'escalation', 'off_topic']);
    }
    if (spec.check === 'router-transitions') {
      const deep = (steps: any[]): any[] => steps.flatMap((s: any) => [s, ...deep(s.steps ?? []), ...deep(s.otherwise ?? [])]);
      const transitions = deep(bundle.nativeProgram.agents.agent_router.instructions).filter((s: any) => s.kind === 'transition');
      expect(transitions.length).toBe(2);
      expect(transitions.map((s: any) => s.target).sort()).toEqual(['customer_authentication', 'product_return']);
    }
    const runOnce = () => harness.command('run', { bundle, tenant, context: structuredClone(context), actions: structuredClone(actions), messages: structuredClone(messages), reasoning: structuredClone((context as any).reasoning) });
    const first = await runOnce();
    if (first.summary.outcome !== 'COMPLETED') console.log(spec.id, JSON.stringify(first.summary.conversation.map((t: any) => [t.turnId, t.kind, t.failure ?? null])));
    expect(first.summary.outcome).toBe('COMPLETED');
    expect(first.summary.conversation.length).toBe(spec.turns + 1);
    for (const [k, v] of Object.entries(spec.terminal)) expect(first.summary.terminalState.userVariables[k]).toEqual(v);
    for (const { turn, action } of spec.toolCalls ?? []) {
      const rounds = first.turns[turn - 1].phases.phase5_execution_synthesis.toolRounds;
      expect(rounds.map((r: any) => r.selectedAction)).toContain(action);
    }
    const validated = await harness.command('validate-trace', { ledger: first.ledger });
    if (!validated.valid) console.log(spec.id, JSON.stringify(validated.results.filter((r: any) => r.verdict !== 'PASS' && r.verdict !== 'WARN')));
    expect(validated.valid).toBe(true);
    const second = await runOnce();
    expect(second.summary.outcome).toBe('COMPLETED');
    expect(norm(second.ledger)).toBe(norm(first.ledger));
  }, 120000);
}
