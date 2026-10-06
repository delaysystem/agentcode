#!/usr/bin/env python3
"""
Spot-checks that the concrete patches proposed in R2-schema.md actually work:
each patch is applied to an in-memory copy of the shipped schema, the fixture
must still validate, and the mutant it targets must flip to REJECT.
Run after probe_schema.py. Nothing here modifies the shipped schema file.
"""
import copy
import json
import re

import yaml
from jsonschema import Draft202012Validator

BASE = '/home/hatch/workspace/tubot-runtime-plan/'
schema = json.load(open(BASE + 'audit-ledger.schema.json'))
plan = open(BASE + 'DEFINITIVE_PLAN.md').read()
FIX = yaml.safe_load(re.findall(r'```yaml\n(.*?)\n```', plan, re.S)[0])


def check(name, patched_schema, mutant_fn, want_fixture='ACCEPT', want_mutant='REJECT'):
    Draft202012Validator.check_schema(patched_schema)
    v = Draft202012Validator(patched_schema)
    f = 'ACCEPT' if not list(v.iter_errors(copy.deepcopy(FIX))) else 'REJECT'
    mdoc = copy.deepcopy(FIX)
    mutant_fn(mdoc)
    m = 'ACCEPT' if not list(v.iter_errors(mdoc)) else 'REJECT'
    ok = (f == want_fixture and m == want_mutant)
    print(f'{"PASS" if ok else "FAIL"}  {name}: fixture={f} (want {want_fixture}), mutant={m} (want {want_mutant})')
    return ok


def turn(d, i):
    return d['conversation'][i]


# P-1 celExpression: ban raw-message references and numeric casts via ECMA lookahead.
s = copy.deepcopy(schema)
s['$defs']['celExpression'] = {
    'type': 'string', 'minLength': 1,
    'pattern': r'^(?!.*\bmessage\s*\.)(?!.*\b(?:double|int)\s*\().*$'}
check('P-1 celExpression pattern', s,
      lambda d: d['subagents'][1].update(entryCondition="message.matches('(?i).*paul.*')"))

# P-2 phases required per turn kind (turn-level allOf if/then).
s = copy.deepcopy(schema)
s['$defs']['turn']['allOf'] += [
    {'if': {'properties': {'kind': {'const': 'user-turn'}}, 'required': ['kind']},
     'then': {'properties': {'phases': {'required': [
         'phase1_intercept', 'phase2_joint_inference', 'phase3_state_transition',
         'phase4_action_gating', 'phase5_execution_synthesis']}}}},
    {'if': {'properties': {'kind': {'const': 'session-init'}}, 'required': ['kind']},
     'then': {'properties': {'phases': {'required': [
         'init_hydration', 'init_gating_and_actions', 'init_routing']}}}}]
check('P-2 phases required per kind', s, lambda d: turn(d, 1).update(phases={}))

# P-3 phase4 split: celRule required in phase-4 evaluations; regating keeps its own def.
s = copy.deepcopy(schema)
s['$defs']['actionEvaluation']['required'] = ['action', 'celRule', 'celOutcome', 'status']
s['$defs']['regatingEvaluation'] = copy.deepcopy(s['$defs']['actionEvaluation'])
s['$defs']['regatingEvaluation']['required'] = ['action', 'celOutcome', 'status']
for ph in s['$defs']['turn']['properties']['phases']['properties'].values():
    if isinstance(ph, dict) and 'properties' in ph and 'toolRounds' in ph.get('properties', {}):
        ph['properties']['toolRounds']['items']['properties']['postActionRegating']['items'] = \
            {'$ref': '#/$defs/regatingEvaluation'}
check('P-3 actionEvaluation split', s,
      lambda d: turn(d, 2)['phases']['phase4_action_gating']['actionEvaluations'][1].pop('celRule'))

# P-4 actionInvocation minimum required set. NOTE: a blanket required set FAILS
# the fixture — the nested toolRound invocation carries no action /
# idempotencyKey (they live on the enclosing round) and the intercept
# dispatch carries no `dispatched` flag. The working patch splits the defs.
s = copy.deepcopy(schema)
s['$defs']['actionInvocation']['required'] = ['action', 'idempotencyKey', 'result']
s['$defs']['toolInvocation'] = {
    'type': 'object',
    'description': 'The dispatch nested inside a tool round. Identity and idempotency live on the enclosing round, so this def must NOT inherit actionInvocation requirements.',
    'required': ['invocationType', 'function', 'result'],
    'properties': {
        'invocationType': {'enum': ['apex', 'flow', 'standard', 'omni-channel-route-work']},
        'function': {'type': 'string'},
        'arguments': {'type': 'object'},
        'result': {'$ref': '#/$defs/actionResult'},
        'setBindingsApplied': {'type': 'array', 'items': {'$ref': '#/$defs/setBinding'}}}}
trp = s['$defs']['turn']['properties']['phases']['properties']['phase5_execution_synthesis']['properties']['toolRounds']
trp['items']['properties']['invocation'] = {'$ref': '#/$defs/toolInvocation'}
check('P-4 actionInvocation required', s,
      lambda d: turn(d, 1)['phases']['phase5_execution_synthesis'].update(actionInvocations=[{}]))

# P-5 intercept dispatch restricted to the transfer action.
s = copy.deepcopy(schema)
ip = s['$defs']['turn']['properties']['phases']['properties']['intercept_procedure']
ip['properties']['dispatch'] = {
    'allOf': [{'$ref': '#/$defs/actionInvocation'}], 'type': 'object',
    'properties': {'action': {'const': 'RequestHumanTransfer'},
                   'invocationType': {'const': 'omni-channel-route-work'}},
    'required': ['action', 'invocationType']}
check('P-5 intercept dispatch const', s,
      lambda d: turn(d, 4)['phases']['intercept_procedure'].update(dispatch={
          'action': 'ProcessRefund', 'invocationType': 'flow', 'dispatched': True,
          'idempotencyKey': 'x', 'result': {'provenance': 'mock', 'status': 'SUCCESS'}}))

# P-6 toolRounds: required fields + prefixItems pinning round numbers 1, 2.
s = copy.deepcopy(schema)
tr = s['$defs']['turn']['properties']['phases']['properties']['phase5_execution_synthesis']['properties']['toolRounds']
tr['items']['required'] = ['round', 'selectedAction', 'argumentsBuiltBy',
                           'preDispatchGateRecheck', 'idempotencyKey', 'invocation']
tr['prefixItems'] = [copy.deepcopy(tr['items']), copy.deepcopy(tr['items'])]
tr['prefixItems'][0]['properties'] = {'round': {'const': 1}}
tr['prefixItems'][1]['properties'] = {'round': {'const': 2}}
tr['items'] = True
check('P-6 toolRounds required + prefixItems', s,
      lambda d: turn(d, 2)['phases']['phase5_execution_synthesis']['toolRounds'][0].update(round=99))

# P-7 slotOp: evidence required for fill/overwrite/append; value forbidden on clear.
s = copy.deepcopy(schema)
s['$defs']['slotOp']['allOf'] = [
    {'if': {'properties': {'op': {'enum': ['fill', 'overwrite', 'append']}}, 'required': ['op']},
     'then': {'required': ['evidence', 'value']}},
    {'if': {'properties': {'op': {'const': 'clear'}}, 'required': ['op']},
     'then': {'not': {'required': ['value']}}}]
check('P-7 slotOp evidence/value discipline', s,
      lambda d: turn(d, 1)['phases']['phase2_joint_inference']['slotOps'].append(
          {'variable': 'is_authenticated', 'op': 'fill', 'value': True}))

# P-8 conversation[0] pinned via prefixItems: turnId 0 and kind session-init.
s = copy.deepcopy(schema)
s['properties']['conversation']['prefixItems'] = [{
    'allOf': [{'$ref': '#/$defs/turn'}], 'type': 'object',
    'properties': {'turnId': {'const': 0}, 'kind': {'const': 'session-init'}}}]
s['properties']['conversation']['items'] = {'$ref': '#/$defs/turn'}
check('P-8 first-turn prefixItems pin', s,
      lambda d: turn(d, 0).update(turnId=5))

# P-9 phase1: matched implies matchedWords non-empty.
s = copy.deepcopy(schema)
p1 = s['$defs']['turn']['properties']['phases']['properties']['phase1_intercept']
p1['allOf'] = (p1.get('allOf') or []) + [
    {'if': {'properties': {'matched': {'const': True}}, 'required': ['matched']},
     'then': {'properties': {'matchedWords': {'minItems': 1}}, 'required': ['matchedWords']}}]
check('P-9 matched implies matchedWords', s,
      lambda d: turn(d, 1)['phases']['phase1_intercept'].update(matched=True, matchedWords=[]))

# P-10 stateAfter minimum required keys (all five fixture turns carry them).
s = copy.deepcopy(schema)
s['$defs']['turn']['properties']['stateAfter']['required'] = [
    'activeSubagent', 'activeTopic', 'message_counter']
check('P-10 stateAfter required keys', s, lambda d: turn(d, 1).update(stateAfter={}))

# P-11 confirmationPolicy: kind condition requires condition.
s = copy.deepcopy(schema)
s['$defs']['confirmationPolicy']['allOf'].append(
    {'if': {'properties': {'kind': {'const': 'condition'}}, 'required': ['kind']},
     'then': {'required': ['condition']}})
check('P-11 policy condition wiring', s,
      lambda d: [a['confirmationPolicy'].update(kind='condition') or
                 a['confirmationPolicy'].pop('thresholdCents')
                 for a in d['actions'] if a['id'] == 'ProcessRefund'])

# P-12 class discipline: outcomes only on escalation; non-escalation requires target+writes.
s = copy.deepcopy(schema)
s['$defs']['action']['allOf'] += [
    {'if': {'properties': {'class': {'not': {'const': 'escalation'}}}, 'required': ['class']},
     'then': {'required': ['target', 'writes'], 'not': {'required': ['outcomes']}}}]
check('P-12 outcomes/target class discipline', s,
      lambda d: [a.update(outcomes=['QUEUED']) for a in d['actions'] if a['id'] == 'ProcessRefund'])
check('P-12b target required for B actions', s,
      lambda d: [a.pop('target') for a in d['actions'] if a['id'] == 'GetOrderSummary'])

# P-13 one shared modelId def (pattern + minLength) for provider, subagent, phase records.
s = copy.deepcopy(schema)
s['$defs']['modelId'] = {'type': 'string', 'minLength': 3,
                         'pattern': r'^[a-z0-9][a-z0-9./-]*$'}
s['$defs']['reasoningProvider']['properties']['modelId'] = {'$ref': '#/$defs/modelId'}
s['$defs']['subagent']['properties']['modelId'] = {
    'anyOf': [{'$ref': '#/$defs/modelId'}, {'type': 'null'}]}
check('P-13 shared modelId def', s, lambda d: d['subagents'][1].update(modelId=''))
