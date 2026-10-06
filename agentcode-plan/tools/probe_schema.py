#!/usr/bin/env python3
"""
Round-2 adversarial probes for audit-ledger.schema.json.

Loads the schema + the YAML fixture from DEFINITIVE_PLAN.md, asserts the
fixture validates, then runs mutants:

  LOOPHOLE  — a broken/invalid ledger. A correct contract should REJECT it.
              If the schema ACCEPTS it, the loophole is proven.
  VARIANT   — a legitimate ledger the runtime could plausibly produce.
              It should be ACCEPTED. If the schema REJECTS it, that is
              false strictness.

Every result printed here is an observed validator verdict, not a guess.
Uses the same validator configuration as validate_schema.py
(Draft202012Validator, NO format_checker) unless a probe says otherwise.
"""
import copy
import json
import re

import yaml
from jsonschema import Draft202012Validator, FormatChecker

BASE = '/home/hatch/workspace/tubot-runtime-plan/'
schema = json.load(open(BASE + 'audit-ledger.schema.json'))
plan = open(BASE + 'DEFINITIVE_PLAN.md').read()
FIXTURE = yaml.safe_load(re.findall(r'```yaml\n(.*?)\n```', plan, re.S)[0])

V = Draft202012Validator(schema)                    # as validate_schema.py
V_FMT = Draft202012Validator(schema, format_checker=FormatChecker())

results = []


def verdict(validator, doc):
    errs = list(validator.iter_errors(doc))
    return ('ACCEPT', '') if not errs else ('REJECT', errs[0].message[:110])


def probe(kind, pid, desc, mutate, validator=V):
    doc = copy.deepcopy(FIXTURE)
    mutate(doc)
    got, why = verdict(validator, doc)
    want = 'REJECT' if kind == 'LOOPHOLE' else 'ACCEPT'
    outcome = 'PROVEN' if (kind == 'LOOPHOLE' and got == 'ACCEPT') else \
              'PROVEN' if (kind == 'VARIANT' and got == 'REJECT') else 'ok'
    results.append((kind, pid, outcome, got, desc, why))
    print(f'[{kind:8}] {pid:34} want={want:6} got={got:6} {outcome:6}  {desc}')
    if why and outcome == 'ok':
        print(f'           first error: {why}')


def turn(doc, i):
    return doc['conversation'][i]


# ---------------------------------------------------------------- sanity
got, _ = verdict(V, FIXTURE)
print(f'[SANITY ] fixture as-is                 got={got} (must be ACCEPT)\n')
assert got == 'ACCEPT'

# ---------------------------------------------------------------- loopholes
probe('LOOPHOLE', 'L01-empty-phases',
      'user turn with phases = {} (no phase records at all)',
      lambda d: turn(d, 1).update(phases={}))

probe('LOOPHOLE', 'L02-phase4-bare',
      'phase4_action_gating = {executed: true} with no intersection, no evaluations, no availableActions',
      lambda d: turn(d, 2)['phases'].update(
          phase4_action_gating={'executed': True}))

probe('LOOPHOLE', 'L03-phase3-no-routing',
      'phase3 executed but routingEvaluations deleted (routing simply not logged)',
      lambda d: turn(d, 2)['phases']['phase3_state_transition'].pop('routingEvaluations'))

probe('LOOPHOLE', 'L04-init-routing-empty',
      'turn 0 init_routing = {} (routingRun has no required fields)',
      lambda d: turn(d, 0)['phases'].update(init_routing={}))

probe('LOOPHOLE', 'L05-empty-invocation',
      'phase5 actionInvocations = [{}] (actionInvocation has zero required fields)',
      lambda d: turn(d, 1)['phases']['phase5_execution_synthesis'].update(
          actionInvocations=[{}]))

probe('LOOPHOLE', 'L06-intercept-dispatches-refund',
      'intercept_procedure.dispatch swapped to ProcessRefund, dispatched, SUCCESS — a refund with no gating, no confirmation',
      lambda d: turn(d, 4)['phases']['intercept_procedure'].update(dispatch={
          'action': 'ProcessRefund', 'invocationType': 'flow',
          'function': 'flow://Process_Refund_To_Original_Payment',
          'dispatched': True, 'idempotencyKey': 'sess:t4:refund',
          'result': {'provenance': 'mock', 'status': 'SUCCESS',
                     'outputs': {'refundReferenceId': 'RF-EVIL'}}}))

probe('LOOPHOLE', 'L07-phase4-eval-no-celrule',
      'turn 2 ProcessRefund evaluation loses celRule but flips to EXPOSED/TRUE (actionEvaluation.celRule is optional)',
      lambda d: turn(d, 2)['phases']['phase4_action_gating']['actionEvaluations'][1].update(
          {'celOutcome': 'TRUE', 'status': 'EXPOSED'}, ) or
          turn(d, 2)['phases']['phase4_action_gating']['actionEvaluations'][1].pop('celRule'))

probe('LOOPHOLE', 'L08-dispatch-despite-false-gate',
      'turn 3 tool round: preDispatchGateRecheck = FALSE and invocation celOutcome = FALSE, still dispatched with SUCCESS result',
      lambda d: (turn(d, 3)['phases']['phase5_execution_synthesis']['toolRounds'][0]
                 .update(preDispatchGateRecheck='FALSE'),
                 turn(d, 3)['phases']['phase5_execution_synthesis']['toolRounds'][0]['invocation']
                 .update(celOutcome='FALSE')))

probe('LOOPHOLE', 'L09-negative-money-in-arguments',
      'turn 3 refund arguments become refundAmountCents = -18900 (arguments map is unconstrained)',
      lambda d: turn(d, 3)['phases']['phase5_execution_synthesis']['toolRounds'][0]
      ['arguments'].update(refundAmountCents=-18900))

probe('LOOPHOLE', 'L10-negative-money-in-outputs',
      'turn 2 GetOrderSummary result outputs become totalCents = -1, ownerContactId = victim id (outputs map is unconstrained)',
      lambda d: turn(d, 2)['phases']['phase5_execution_synthesis']['toolRounds'][0]
      ['invocation']['result']['outputs'].update(totalCents=-1))

probe('LOOPHOLE', 'L11-stateAfter-invented-vars',
      'stateAfter gains order_total_usd = 189.5 (float money returns) and verified_total_shadow_cents = -50000 via additionalProperties:true',
      lambda d: turn(d, 2)['stateAfter'].update(
          order_total_usd=189.5, verified_total_shadow_cents=-50000))

probe('LOOPHOLE', 'L12-genesis-float-and-null',
      'genesis mutableVariables gains order_total = 189.5 (number allowed) and mystery_var = null via additionalProperties',
      lambda d: d['genesisState']['mutableVariables'].update(
          order_total=189.5, mystery_var=None))

probe('LOOPHOLE', 'L13-slotop-tier0-no-evidence',
      'phase2 gains a slotOp filling Tier-0 is_authenticated = true, with NO evidence string (evidence is optional)',
      lambda d: turn(d, 1)['phases']['phase2_joint_inference']['slotOps'].append(
          {'variable': 'is_authenticated', 'op': 'fill', 'value': True}))

probe('LOOPHOLE', 'L14-cel-raw-text-and-cast',
      "a subagent entryCondition becomes the v1 sin: message.matches('(?i).*paul.*'); ProcessRefund topic gate becomes literal 'true'",
      lambda d: (d['subagents'][1].update(
          entryCondition="message.matches('(?i).*paul.*')"),
          d['topics'][4]['actionGating'].update(ProcessRefund='true')))

probe('LOOPHOLE', 'L15-impossible-timestamp',
      'sessionStartedAt = 2026-13-40T25:61:61Z (pattern counts digits only; validate_schema.py never enables format assertions)',
      lambda d: d.update(sessionStartedAt='2026-13-40T25:61:61Z'))

probe('LOOPHOLE', 'L15b-impossible-ts-with-fmtchecker',
      'same impossible timestamp, but validator WITH FormatChecker (isolates whether format would save it)',
      lambda d: d.update(sessionStartedAt='2026-13-40T25:61:61Z'),
      validator=V_FMT)

probe('LOOPHOLE', 'L16-garbage-model-ids',
      'reasoningProvider.modelId = "x"; subagent modelId = "" (no pattern/minLength); phase2 modelId = "not-a-model!!"',
      lambda d: (d['reasoningProvider'].update(modelId='x'),
                 d['subagents'][1].update(modelId=''),
                 turn(d, 1)['phases']['phase2_joint_inference'].update(modelId='not-a-model!!')))

probe('LOOPHOLE', 'L17-outcomes-on-refund',
      'outcomes (transferStatus list) added to ProcessRefund, a non-transfer action; schema restricts nothing by class',
      lambda d: [a.update(outcomes=['QUEUED', 'CONNECTED']) for a in d['actions']
                 if a['id'] == 'ProcessRefund'])

probe('LOOPHOLE', 'L18-action-without-target',
      'GetOrderSummary loses its target entirely (only A-financial actions are forced to carry one)',
      lambda d: [a.pop('target') for a in d['actions'] if a['id'] == 'GetOrderSummary'])

probe('LOOPHOLE', 'L19-policy-condition-missing',
      'confirmationPolicy kind flipped to "condition" with no condition field (only amount-threshold is wired to its required field)',
      lambda d: [a['confirmationPolicy'].update(kind='condition') or
                 a['confirmationPolicy'].pop('thresholdCents')
                 for a in d['actions'] if a['id'] == 'ProcessRefund'])

probe('LOOPHOLE', 'L20-duplicate-subagent-id',
      'a second subagent also id="service" (priority 21) appended; duplicate priority also present — id uniqueness is not expressible but is worth proving absent',
      lambda d: d['subagents'].append({**copy.deepcopy(d['subagents'][1]), 'priority': 21}))

probe('LOOPHOLE', 'L21-intercept-plus-phase5',
      'intercepted turn 4 ALSO runs phase5 executed:true with a tool invocation (contradicts the intercept contract; phase coexistence is unchecked)',
      lambda d: turn(d, 4)['phases'].update(phase5_execution_synthesis={
          'executed': True, 'synthesisMode': 'LLM',
          'actionInvocations': [{'action': 'ProcessRefund', 'dispatched': True,
                                 'result': {'provenance': 'mock', 'status': 'SUCCESS'}}]}))

probe('LOOPHOLE', 'L22-matched-no-words',
      'phase1_intercept matched = true but matchedWords = [] on a synthetic turn 1 copy',
      lambda d: turn(d, 1)['phases']['phase1_intercept'].update(matched=True, matchedWords=[]))

probe('LOOPHOLE', 'L23-fifty-invocations',
      'phase5 actionInvocations padded to 25 entries (toolRounds is capped at 2; actionInvocations is not capped at all)',
      lambda d: turn(d, 2)['phases']['phase5_execution_synthesis'].update(
          actionInvocations=[{'action': 'GetOrderSummary', 'dispatched': True,
                              'result': {'provenance': 'mock', 'status': 'SUCCESS'}}] * 25))

probe('LOOPHOLE', 'L24-toolround-99',
      'toolRounds[0].round = 99 and a second round also numbered 99 (round sequence is untyped beyond minimum 1)',
      lambda d: turn(d, 2)['phases']['phase5_execution_synthesis']['toolRounds'][0].update(round=99))

probe('LOOPHOLE', 'L25-stateAfter-empty',
      'a user turn with stateAfter = {} (no required keys, additionalProperties true)',
      lambda d: turn(d, 1).update(stateAfter={}))

# --------------------------------------- cross-field (expected validator-side)
probe('LOOPHOLE', 'X01-turnids-scrambled',
      'turnIds become 0,7,7,42,100 — sequential ids are NOT schema-expressible; must stay with the trace validator (recorded here so the boundary is proven, not assumed)',
      lambda d: [t.update(turnId=x) for t, x in zip(d['conversation'], [0, 7, 7, 42, 100])])

probe('LOOPHOLE', 'X02-winner-lies',
      'turn 2 routing winner flipped to fraud-review although its evaluation is FALSE — cross-field, validator-side',
      lambda d: turn(d, 2)['phases']['phase3_state_transition']['routingEvaluations'].update(winner='fraud-review'))

probe('LOOPHOLE', 'X03-counter-lies',
      'terminal message_counter = 999 — closure against user turns is validator-side',
      lambda d: d['terminalState']['userVariables'].update(message_counter=999))

probe('LOOPHOLE', 'X04-live-mode-mock-results',
      'executionMode = live while every action result still carries provenance mock — coherence is validator-side',
      lambda d: d.update(executionMode='live'))

# ---------------------------------------------------------------- variants
probe('VARIANT', 'V01-anonymous-session',
      'legitimate unauthenticated web-chat session: linkedVariables carries channel only, no contact_id',
      lambda d: d['genesisState']['linkedVariables'].pop('contact_id'))

probe('VARIANT', 'V02-agent-without-refunds',
      'a different agent (appointments) whose variable registry has no refund_* variables at all: genesis drops them',
      lambda d: [d['genesisState']['mutableVariables'].pop(k) for k in
                 ['claimed_order_total_cents', 'verified_order_total_cents',
                  'verified_order_owner_matches_subject', 'refund_confirmed', 'refund_executed']])

probe('VARIANT', 'V03-einstein-era-turn-field',
      'an Einstein-era ledger turn recording dialog stack state as an extra turn field',
      lambda d: turn(d, 1).update(botDialogStack=['OrderStatusDialog']))

probe('VARIANT', 'V04-einstein-era-phase',
      'an Einstein-era ledger recording an extra phase key for stack-frame execution',
      lambda d: turn(d, 1)['phases'].update(bot_stack_frames={'executed': True}))

probe('VARIANT', 'V05-trace-version-2.1',
      'the same ledger emitted by a trace schema 2.1 runtime (const pins 2.0)',
      lambda d: d.update(traceSchemaVersion='2.1'))

probe('VARIANT', 'V06-fractional-seconds',
      'timestamps with milliseconds, as real clock sources emit: 2026-10-03T17:44:00.123Z',
      lambda d: d.update(sessionStartedAt='2026-10-03T17:44:00.123Z'))

probe('VARIANT', 'V07-offset-timestamp',
      'timestamps carrying a numeric offset instead of Z: 2026-10-03T10:44:00-07:00',
      lambda d: d.update(sessionStartedAt='2026-10-03T10:44:00-07:00'))

probe('VARIANT', 'V08-output-without-reasoning',
      'a template turn whose turnOutput omits the reasoning field (required even when null-valued in spirit)',
      lambda d: turn(d, 4)['turnOutput'].pop('reasoning'))

probe('VARIANT', 'V09-failed-transfer-turn',
      'control variant that SHOULD pass: turn 4 transfer result becomes FAILED_NO_AGENT_AVAILABLE, terminal status follows',
      lambda d: (turn(d, 4)['phases']['intercept_procedure']['dispatch']['result']
                 .update(transferStatus='FAILED_NO_AGENT_AVAILABLE'),
                 turn(d, 4)['stateAfter'].update(transfer_status='FAILED_NO_AGENT_AVAILABLE'),
                 d['terminalState']['userVariables'].update(transfer_status='FAILED_NO_AGENT_AVAILABLE')))

probe('VARIANT', 'V10-clarification-turn',
      'control variant that SHOULD pass: a clarification turn — phase2 executed with needsClarification, phase5 executed:false template, llmCalls 1',
      lambda d: turn(d, 1).update(llmCallsThisTurn=1) or
                turn(d, 1)['phases'].update(
                    phase2_joint_inference={'executed': True,
                                            'flags': {'needsClarification': True, 'language': 'en'}},
                    phase5_execution_synthesis={'executed': False, 'reason': 'clarification'}))

probe('VARIANT', 'V11-rest-action-target',
      'an invocable REST action added with target https://… (pattern allows only apex/flow/standard/omni)',
      lambda d: d['actions'].append({'id': 'LookupWeather', 'class': 'C-standard',
                                      'target': 'https://api.example.com/weather',
                                      'writes': [], 'faults': ['timeout']}))

probe('VARIANT', 'V12-topic-kind-custom',
      'a topic authored with kind "custom" (enum admits only system/standard)',
      lambda d: d['topics'][1].update(kind='custom'))

# ---------------------------------------------------------------- summary
prov = [r for r in results if r[2] == 'PROVEN']
print(f'\n==== {len(prov)} proven findings of {len(results)} probes ====')
for kind, pid, _, got, desc, _ in prov:
    print(f'  {pid}: schema {got} — {desc}')
print('\nfixture bundleHash hex length:', len(FIXTURE['bundleHash'].split(':')[1]),
      '(a real sha256 hex digest is 64)')
