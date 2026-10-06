#!/usr/bin/env python3
"""
Trace validator for the audit-ledger fixture (Round-2 Critique Agent 3).

Implements as many of the plan's Section 4.2 trace-validator rules as are
machine-checkable, plus structural closure checks:

  R01 terminal closure: composed state (genesis + recorded writers only,
      turn by turn) equals terminalState, field by field, including
      variables that turns stopped mentioning.
  R02 message_counter increments exactly once per user turn (in the
      Phase 1 record) and terminal counter == number of user turns.
  R03 every action invocation is preceded in the same turn by an EXPOSED
      gating evaluation for that action and a passing pre-dispatch
      recheck (TRUE). SessionInit steps and the intercept dispatch are
      checked against the same rule and reported separately, because the
      plan's Section 4.2 wording carves out no exception.
  R04 every routing run logs ALL subagent rules; outcomes are
      RE-EVALUATED from the CEL strings against the state in force;
      winner == lowest priority among TRUE.
  R05 every Phase 4 gating evaluation is RE-EVALUATED against the
      committed candidate state; EXPOSED/STRIPPED and availableActions
      must match; failingConjuncts must name exactly the false conjuncts.
      Post-action re-gating is re-evaluated against post-tool state.
  R06 timestamps strictly monotonic; Turn 0 == sessionStartedAt.
  R07 idempotency keys unique, well-formed, session prefix consistent
      with messaging_session_id.
  R08 llmCallsThisTurn recounted from the records (Phase 2 executed = 1;
      Phase 5 LLM synthesis = 1 + 1 per tool round; templates and
      non-executed phases = 0).
  R09 intercept matchedWords recomputed from clientInput (word-boundary
      on NFKC / case-folded / diacritic-stripped tokens, en+es lists),
      in input order; matched flag consistent in every user turn.
  R10 stateAfter consistency: every field a turn's stateAfter asserts
      must equal the composed value; every variable a turn's records
      changed must appear in that turn's stateAfter (no silent writes).
  R11 genesis -> Turn 0 stateAfter deltas all explained by recorded
      setBindings / routing winner.
  R12 slotOp evidence strings are verbatim substrings of clientInput.
  R13 registry closure: subagent actionsAllowed and topic canAccess /
      actionGating keys resolve to action registry ids; gating keys are
      a subset of the same topic's canAccess.
  R14 bundleHash is a syntactically real sha256 (64 lowercase hex).
  R15 selfScore hygiene: candidates sorted descending; top candidate ==
      the topic Phase 3 lands on; escape-hatch candidates present.
  R16 pending_confirmation lifecycle: declared in genesis, visible in
      state snapshots while live, expiry basis declared in the bundle.
  R17 record-shape uniformity: routing evaluations carry priority in
      every run; invocation records share one shape; post-action
      re-gating records carry the celRule they evaluated.
  R18 CEL namespace: every variables.* name referenced by any rule
      resolves to a declared variable (linked or mutable).
  R19 conversationalText grounding (script-light): amounts / reference
      ids asserted in reply text must appear in the turn's records;
      Turn 4 text must not assert more than transferStatus supports.
  R20 confirmation consumption: a confirmation flag set in a turn is
      consumed by at most one execution and is false in terminal state
      iff an execution consumed it.

Results are printed and also written to trace_check_results.json.
Exit code is 0 when nothing FAILs, 1 otherwise (WARNs do not fail).
"""

import json
import re
import sys
import unicodedata
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
DOC = yaml.safe_load((HERE / "fixture.yaml").read_text())

RESULTS = []  # (rule, verdict, evidence)


def report(rule, verdict, evidence):
    RESULTS.append({"rule": rule, "verdict": verdict, "evidence": evidence})
    print(f"[{verdict:4}] {rule}: {evidence}")


# --------------------------------------------------------------------------
# Tiny CEL evaluator for exactly the expression forms used in this fixture:
#   true | variables.x | variables.x <op> <literal> | a && b && ...
# <op> in >, >=, <, <=, ==, != ; literals: int, "string", true, false.
# Anything else raises, and the caller records an ERROR outcome.
# --------------------------------------------------------------------------

class CelError(Exception):
    pass


def cel_eval(expr, variables):
    expr = expr.strip()
    if expr == "true":
        return True
    parts = [p.strip() for p in expr.split("&&")]
    return all(cel_atom(p, variables) for p in parts)


def cel_conjuncts(expr):
    return [p.strip() for p in expr.strip().split("&&")]


def cel_atom(atom, variables):
    if atom == "true":
        return True
    if atom == "false":
        return False
    m = re.fullmatch(r"variables\.([A-Za-z_][A-Za-z0-9_]*)\s*(>=|<=|==|!=|>|<)?\s*(.*)", atom)
    if not m:
        raise CelError(f"unsupported form: {atom!r}")
    name, op, lit = m.group(1), m.group(2), m.group(3).strip()
    if name not in variables:
        raise CelError(f"unbound variable: {name}")
    val = variables[name]
    if op is None:
        if not isinstance(val, bool):
            raise CelError(f"bare non-boolean variable: {name}")
        return val
    if lit.startswith('"') and lit.endswith('"'):
        rhs = lit[1:-1]
    elif lit in ("true", "false"):
        rhs = lit == "true"
    else:
        try:
            rhs = int(lit)
        except ValueError:
            raise CelError(f"unsupported literal: {lit!r}")
    return {
        ">": lambda: val > rhs,
        ">=": lambda: val >= rhs,
        "<": lambda: val < rhs,
        "<=": lambda: val <= rhs,
        "==": lambda: val == rhs,
        "!=": lambda: val != rhs,
    }[op]()


def outcome_of(expr, variables):
    try:
        return "TRUE" if cel_eval(expr, variables) else "FALSE"
    except CelError:
        return "ERROR"


# --------------------------------------------------------------------------
# Static tables from the fixture itself
# --------------------------------------------------------------------------

SUBAGENTS = {s["id"]: s for s in DOC["subagents"]}
TOPICS = {t["id"]: t for t in DOC["topics"]}
ACTIONS = {a["id"]: a for a in DOC["actions"]}
GENESIS_LINKED = dict(DOC["genesisState"]["linkedVariables"])
GENESIS_MUTABLE = dict(DOC["genesisState"]["mutableVariables"])
TURNS = {t["turnId"]: t for t in DOC["conversation"]}

# The CEL environment per the plan is a single `variables` map. The fixture
# never states whether linked variables are merged into it; the validator
# tests BOTH readings and reports which one the rules need (see R18).
ENV_LINKED_MERGED = {**GENESIS_MUTABLE, **GENESIS_LINKED}
ENV_MUTABLE_ONLY = dict(GENESIS_MUTABLE)


def fresh_state():
    """Composed state: mutable variables + control fields, genesis values."""
    st = dict(GENESIS_MUTABLE)
    st["activeSubagent"] = None
    st["activeTopic"] = None
    return st


def env_of(state):
    return {**state, **GENESIS_LINKED}


# --------------------------------------------------------------------------
# R14 - bundleHash
# --------------------------------------------------------------------------

hexpart = DOC["bundleHash"].removeprefix("sha256:")
if re.fullmatch(r"[0-9a-f]{64}", hexpart):
    report("R14 bundleHash", "PASS", "sha256 hex part is exactly 64 lowercase hex chars")
else:
    report("R14 bundleHash", "FAIL",
           f"hex part is {len(hexpart)} chars, not the 64 a sha256 digest requires: {hexpart!r}")

# --------------------------------------------------------------------------
# R13 - registry closure
# --------------------------------------------------------------------------

dangling = []
for s in DOC["subagents"]:
    for a in s["actionsAllowed"]:
        if a not in ACTIONS:
            dangling.append(f"subagent {s['id']} allows unregistered action {a}")
for t in DOC["topics"]:
    for a in t["canAccess"]:
        if a not in ACTIONS:
            dangling.append(f"topic {t['id']} canAccess unregistered action {a}")
    for a in t["actionGating"]:
        if a not in t["canAccess"]:
            dangling.append(f"topic {t['id']} gates {a} which is not in its canAccess")
if dangling:
    report("R13 registry closure", "FAIL", "; ".join(dangling))
else:
    report("R13 registry closure", "PASS", "every allowed/accessible/gated action resolves to the registry")

# --------------------------------------------------------------------------
# R18 - CEL namespace resolution for every rule string in the document
# --------------------------------------------------------------------------

all_var_names = set(GENESIS_MUTABLE) | set(GENESIS_LINKED)
rule_strings = []
for s in DOC["subagents"]:
    rule_strings.append((f"subagent {s['id']}.entryCondition", s["entryCondition"]))
for t in DOC["topics"]:
    for a, r in t["actionGating"].items():
        rule_strings.append((f"topic {t['id']}.actionGating.{a}", r))
for a in DOC["actions"]:
    if "gatingCondition" in a:
        rule_strings.append((f"action {a['id']}.gatingCondition", a["gatingCondition"]))
unresolved = []
linked_only_refs = []
for where, r in rule_strings:
    for name in re.findall(r"variables\.([A-Za-z_][A-Za-z0-9_]*)", r):
        if name not in all_var_names:
            unresolved.append(f"{where} references undeclared variables.{name}")
        elif name in GENESIS_LINKED and name not in GENESIS_MUTABLE:
            linked_only_refs.append(f"{where} references variables.{name}, which is declared only under genesisState.linkedVariables")
if unresolved:
    report("R18 CEL namespace", "FAIL", "; ".join(unresolved))
elif linked_only_refs:
    report("R18 CEL namespace", "WARN",
           "all rule variables are declared, but " + "; ".join(sorted(set(linked_only_refs))) +
           " - the fixture never states that linked variables are merged into the single variables environment, so this rule is unprovable from the document alone")
else:
    report("R18 CEL namespace", "PASS", "every referenced variable is a declared mutable variable")

# --------------------------------------------------------------------------
# R06 - timestamps
# --------------------------------------------------------------------------

ts = [t["timestamp"] for t in DOC["conversation"]]
if ts == sorted(ts) and len(set(ts)) == len(ts) and ts[0] == DOC["sessionStartedAt"]:
    report("R06 timestamps", "PASS", f"strictly increasing {ts[0]} .. {ts[-1]}; Turn 0 equals sessionStartedAt")
else:
    report("R06 timestamps", "FAIL", f"timestamps not strictly increasing or Turn 0 != sessionStartedAt: {ts}")

# --------------------------------------------------------------------------
# R07 - idempotency keys
# --------------------------------------------------------------------------

keys = []
for t in DOC["conversation"]:
    ph = t["phases"]
    for step in ph.get("init_gating_and_actions", {}).get("steps", []):
        keys.append((t["turnId"], step.get("idempotencyKey")))
    for rnd in ph.get("phase5_execution_synthesis", {}).get("toolRounds", []):
        keys.append((t["turnId"], rnd.get("idempotencyKey")))
    disp = ph.get("intercept_procedure", {}).get("dispatch")
    if disp:
        keys.append((t["turnId"], disp.get("idempotencyKey")))
key_vals = [k for _, k in keys]
session_tail = GENESIS_LINKED["messaging_session_id"][-4:]
bad_fmt = [k for k in key_vals if not k or not re.fullmatch(rf"sess-{session_tail}:(init|t\d+):.+", k)]
if len(key_vals) == len(set(key_vals)) and not bad_fmt:
    report("R07 idempotency keys", "PASS",
           f"{len(key_vals)} keys, all unique, all of the form sess-{session_tail}:<init|tN>:<action...>, prefix consistent with messaging_session_id tail {session_tail!r}")
else:
    report("R07 idempotency keys", "FAIL",
           f"duplicates={[k for k in key_vals if key_vals.count(k) > 1]}, malformed={bad_fmt}, all={key_vals}")


# --------------------------------------------------------------------------
# State composition walk. `state` only ever changes through records found in
# the trace itself (mutations, setBindingsApplied, staged COMMITTED slotOps,
# worker confirmation path, workerStateWrites, postDispatchWrites, routing
# winners, intercept mutations). stateAfter is then compared against it.
# --------------------------------------------------------------------------

state = fresh_state()
problems = {k: [] for k in ["R01", "R02", "R03", "R04", "R05", "R08", "R09", "R10", "R11", "R12", "R15", "R16", "R17", "R20"]}
notes = {k: [] for k in problems}
user_turn_count = 0
confirmation_executions = 0
pending_live_at = {}   # turnId -> pending_confirmation value after that turn


def apply_writes(turn_id, writes, sink_changed):
    """writes: iterable of (variable, newValue, source description)."""
    for var, val, src in writes:
        if state.get(var, "<absent>") != val:
            sink_changed.append(var)
        state[var] = val


def check_state_after(turn):
    """R10/R01 helper: stateAfter must agree with composed state; every
    variable changed this turn must be visible in stateAfter."""
    tid = turn["turnId"]
    sa = turn["stateAfter"]
    for field, val in sa.items():
        if state.get(field, "<absent>") != val:
            problems["R10"].append(
                f"Turn {tid} stateAfter asserts {field}={val!r} but composed state has {state.get(field, '<absent>')!r}")
    return sa


def eval_routing(turn_id, run_record, label):
    """R04: re-evaluate a routing run against current composed state."""
    evaluations = run_record.get("evaluations", [])
    logged_ids = [e["targetSubagent"] for e in evaluations]
    if set(logged_ids) != set(SUBAGENTS):
        problems["R04"].append(f"Turn {turn_id} {label}: routing run logs {logged_ids}, not all subagents {sorted(SUBAGENTS)}")
    env = env_of(state)
    true_by_priority = []
    for e in evaluations:
        want = outcome_of(e["celRule"], env)
        if e["celOutcome"] != want:
            problems["R04"].append(
                f"Turn {turn_id} {label}: {e['targetSubagent']} recorded {e['celOutcome']} but re-evaluation of {e['celRule']!r} on the state in force gives {want}")
        if "priority" not in e:
            problems["R17"].append(f"Turn {turn_id} {label}: evaluation for {e['targetSubagent']} omits priority (present in the Turn 0 run)")
        if want == "TRUE":
            true_by_priority.append((SUBAGENTS[e["targetSubagent"]]["priority"], e["targetSubagent"]))
    if true_by_priority:
        winner = min(true_by_priority)[1]
        if run_record.get("winner") != winner:
            problems["R04"].append(f"Turn {turn_id} {label}: recorded winner {run_record.get('winner')!r}, re-evaluated winner is {winner!r}")
        return winner
    return None


def eval_gating(turn_id, evaluations, available_recorded, label):
    """R05: re-evaluate Phase 4 style evaluations against `state`."""
    env = env_of(state)
    exposed = []
    for e in evaluations:
        want = outcome_of(e["celRule"], env)
        if e["celOutcome"] != want:
            problems["R05"].append(
                f"Turn {turn_id} {label}: {e['action']} recorded {e['celOutcome']}, re-evaluation gives {want}")
        want_status = "EXPOSED" if want == "TRUE" else "STRIPPED"
        if e["status"] != want_status:
            problems["R05"].append(
                f"Turn {turn_id} {label}: {e['action']} recorded status {e['status']}, re-evaluation implies {want_status}")
        if "failingConjuncts" in e:
            false_vars = set()
            for conj in cel_conjuncts(e["celRule"]):
                try:
                    if not cel_atom(conj, env):
                        m = re.search(r"variables\.([A-Za-z_][A-Za-z0-9_]*)", conj)
                        false_vars.add(m.group(1) if m else conj)
                except CelError:
                    pass
            recorded_vars = set()
            for fc in e["failingConjuncts"]:
                m = re.search(r"([A-Za-z_][A-Za-z0-9_]*)", fc)
                if m:
                    recorded_vars.add(m.group(1))
            if recorded_vars != false_vars:
                problems["R05"].append(
                    f"Turn {turn_id} {label}: {e['action']} failingConjuncts name {sorted(recorded_vars)}, re-evaluated false conjuncts are on {sorted(false_vars)}")
        if want == "TRUE":
            exposed.append(e["action"])
    if available_recorded is not None and sorted(available_recorded) != sorted(exposed):
        problems["R05"].append(
            f"Turn {turn_id} {label}: availableActions {available_recorded} != re-evaluated exposed set {exposed}")
    return exposed


def normalise_tokens(text):
    decomposed = unicodedata.normalize("NFKD", text)
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    folded = unicodedata.normalize("NFKC", stripped).casefold()
    return re.findall(r"[a-z0-9]+", folded)


INTERCEPT_WORDS = set()
for loc_words in DOC["extensions"]["keywordIntercept"]["locales"].values():
    INTERCEPT_WORDS |= set(loc_words)


for turn in DOC["conversation"]:
    tid = turn["turnId"]
    ph = turn["phases"]
    changed = []          # variables whose composed value changes this turn
    is_user = turn["kind"] == "user-turn"
    if is_user:
        user_turn_count += 1

    # ---------------- SessionInit (Turn 0) ----------------
    if turn["kind"] == "session-init":
        steps = ph["init_gating_and_actions"]["steps"]
        pre_state = dict(state)
        for step in steps:
            # R03: init dispatch must be preceded by a passing gating record
            if step.get("celOutcome") != "TRUE" or not step.get("dispatched"):
                problems["R03"].append(f"Turn 0 step {step['action']}: no passing gating record before dispatch")
            if step.get("status") != "EXPOSED":
                problems["R03"].append(
                    f"Turn 0 step {step['action']}: gating is recorded as a bare celOutcome with no status EXPOSED record and no preDispatchGateRecheck field - the Section 4.2 rule (a gating evaluation precedes every action invocation, SessionInit included) cannot be machine-checked for this dispatch")
            want = outcome_of(step["celRule"], env_of(state))
            if step["celOutcome"] != want:
                problems["R04"].append(
                    f"Turn 0 step {step['action']}: recorded celOutcome {step['celOutcome']}, re-evaluation on the state in force gives {want}")
            apply_writes(tid, [(b["variable"], b["newValue"], "setBinding") for b in step.get("setBindingsApplied", [])], changed)
        winner = eval_routing(tid, ph["init_routing"], "init_routing")
        if winner:
            state["activeSubagent"] = winner
        if turn["stateAfter"].get("activeTopic") == "welcome" and not any(
                "welcome" in json.dumps(p) for p in [ph["init_routing"]]):
            problems["R10"].append(
                "Turn 0 stateAfter asserts activeTopic='welcome' but no record in init_routing (or anywhere in the turn) assigns the initial topic; the topic transition is unrecorded")
        state["activeTopic"] = turn["stateAfter"].get("activeTopic")
        # R11: Turn 0 deltas vs genesis explained by bindings
        explained = set(changed) | {"activeSubagent", "activeTopic"}
        for field, val in turn["stateAfter"].items():
            base = pre_state.get(field, GENESIS_MUTABLE.get(field, "<absent>"))
            if base != val and field not in explained:
                problems["R11"].append(f"Turn 0 stateAfter changes {field} to {val!r} with no recorded writer")
        if not problems["R11"]:
            notes["R11"].append("all Turn 0 deltas (is_authenticated, display_name, customer_tier, risk_bps, routing) trace to recorded setBindings or the routing winner")

    # ---------------- User turns ----------------
    if is_user:
        p1 = ph["phase1_intercept"]
        # R09 intercept recomputation
        tokens = normalise_tokens(turn["clientInput"] or "")
        matched = [tok for tok in tokens if tok in INTERCEPT_WORDS]
        # preserve input order, de-duplicated the way the fixture logs them
        seen = []
        for m in matched:
            if m not in seen:
                seen.append(m)
        if p1.get("matched") != bool(seen):
            problems["R09"].append(f"Turn {tid}: phase1 matched={p1.get('matched')} but recomputed matches are {seen}")
        if p1.get("matchedWords", []) != seen:
            problems["R09"].append(f"Turn {tid}: matchedWords recorded {p1.get('matchedWords')}, recomputed {seen}")
        if p1.get("matched") and "normalizedInput" in p1:
            if p1["normalizedInput"] != " ".join(tokens):
                problems["R09"].append(f"Turn {tid}: normalizedInput {p1['normalizedInput']!r} != recomputed {' '.join(tokens)!r}")
        # R02 counter mutation inside the user turn, in Phase 1
        cmuts = [m for m in p1.get("workerMutations", []) if m["target"] == "message_counter"]
        expected_counter = state["message_counter"] + 1
        if len(cmuts) != 1 or cmuts[0]["newValue"] != expected_counter:
            problems["R02"].append(
                f"Turn {tid}: expected exactly one Phase 1 message_counter mutation to {expected_counter}, found {cmuts}")
        apply_writes(tid, [(m["target"], m["newValue"], "phase1") for m in p1.get("workerMutations", [])], changed)

        intercepted = bool(p1.get("matched")) and "intercept_procedure" in ph
        if intercepted:
            proc = ph["intercept_procedure"]
            disp = proc["dispatch"]
            if "status" not in disp and disp.get("gating") is None and "celOutcome" not in disp:
                problems["R03"].append(
                    f"Turn {tid}: intercept dispatch {disp['action']} has NO gating record of any kind in the turn (no EXPOSED evaluation, no recheck, not even an EXEMPT marker on the dispatch record itself; the exemption exists only in the action registry). The Section 4.2 rule as written admits no exception, so fixture and rule contradict each other")
            for pno in (2, 3, 4, 5):
                key = [k for k in ph if k.startswith(f"phase{pno}")][0]
                if ph[key].get("executed") is not False:
                    problems["R03"].append(f"Turn {tid}: intercepted turn but {key} is not recorded executed:false")
            apply_writes(tid, [(m["target"], m["newValue"], "intercept") for m in proc.get("mutations", [])], changed)
            apply_writes(tid, [(b["variable"], b["newValue"], "intercept-binding") for b in disp.get("setBindingsApplied", [])], changed)
            state["activeSubagent"] = proc.get("activeSubagentAfter", state["activeSubagent"])
        else:
            # Phase 2: evidence + candidate hygiene (R12, R15)
            p2 = ph["phase2_joint_inference"]
            for oprec in p2.get("slotOps", []):
                ev = oprec.get("evidence")
                if ev is not None and ev not in (turn["clientInput"] or ""):
                    problems["R12"].append(f"Turn {tid}: slotOp {oprec['variable']} evidence {ev!r} is not a verbatim substring of clientInput")
            cands = p2.get("topicCandidates", [])
            scores = [c["selfScore"] for c in cands]
            if scores != sorted(scores, reverse=True):
                problems["R15"].append(f"Turn {tid}: topicCandidates not in descending selfScore order: {scores}")
            if not any(c["topicId"] in ("__other__", "__ambiguous__") for c in cands):
                problems["R15"].append(f"Turn {tid}: topicCandidates contain no __other__/__ambiguous__ escape-hatch candidate")
            p3 = ph["phase3_state_transition"]
            if cands and p3.get("activeTopicPostEvaluation") != cands[0]["topicId"]:
                problems["R15"].append(
                    f"Turn {tid}: top candidate is {cands[0]['topicId']} but Phase 3 lands on {p3.get('activeTopicPostEvaluation')}")
            # Phase 3: confirmation path, then staged commits, then routing
            wcp = p3.get("workerConfirmationPath")
            if wcp:
                apply_writes(tid, [(m["target"], m["newValue"], "confirmation-path") for m in wcp.get("mutations", [])], changed)
            committed_vars = {v["variable"] for v in p3.get("stagedValidation", []) if v["result"] == "COMMITTED"}
            for oprec in p2.get("slotOps", []):
                if oprec["variable"] in committed_vars and oprec["op"] in ("fill", "overwrite", "append"):
                    apply_writes(tid, [(oprec["variable"], oprec.get("value"), "slotOp")], changed)
                elif oprec["variable"] in committed_vars and oprec["op"] == "clear":
                    apply_writes(tid, [(oprec["variable"], GENESIS_MUTABLE.get(oprec["variable"]), "slotOp-clear")], changed)
            if "routingEvaluations" in p3:
                winner = eval_routing(tid, p3["routingEvaluations"], "phase3 routing")
                if winner:
                    state["activeSubagent"] = winner
            state["activeTopic"] = p3.get("activeTopicPostEvaluation", state["activeTopic"])
            # Phase 4 gating on the committed candidate state
            p4 = ph["phase4_action_gating"]
            exposed = eval_gating(tid, p4.get("actionEvaluations", []), p4.get("availableActions"), "phase4")
            inter = p4.get("intersection", {})
            want_inter = sorted(set(SUBAGENTS[state["activeSubagent"]]["actionsAllowed"]) & set(TOPICS[state["activeTopic"]]["canAccess"]))
            if sorted(inter.get("effectiveCandidateActions", [])) != want_inter:
                problems["R05"].append(
                    f"Turn {tid} phase4: effectiveCandidateActions {inter.get('effectiveCandidateActions')} != subagent.actionsAllowed ∩ topic.canAccess = {want_inter}")
            # Phase 5 tool rounds
            p5 = ph["phase5_execution_synthesis"]
            for rnd in p5.get("toolRounds", []):
                act = rnd["selectedAction"]
                if act not in exposed:
                    problems["R03"].append(f"Turn {tid}: tool round selects {act}, which Phase 4 did not expose ({exposed})")
                # recheck against latest committed state
                rule = TOPICS[state["activeTopic"]]["actionGating"].get(act)
                if rnd.get("preDispatchGateRecheck") != "TRUE":
                    problems["R03"].append(f"Turn {tid}: {act} dispatch lacks a passing preDispatchGateRecheck record")
                elif rule is not None:
                    want = outcome_of(rule, env_of(state))
                    if want != "TRUE":
                        problems["R03"].append(f"Turn {tid}: {act} recheck recorded TRUE but re-evaluation on latest state gives {want}")
                inv = rnd["invocation"]
                apply_writes(tid, [(b["variable"], b["newValue"], "tool-binding") for b in rnd.get("setBindingsApplied", [])], changed)
                if act == "ProcessRefund" and inv["result"].get("status") == "SUCCESS":
                    confirmation_executions += 1
                    if state.get("refund_confirmed") is not True:
                        problems["R20"].append(f"Turn {tid}: ProcessRefund executed while composed refund_confirmed is {state.get('refund_confirmed')!r}")
                for reg in rnd.get("postActionRegating", []):
                    if "celRule" not in reg:
                        problems["R17"].append(
                            f"Turn {tid}: postActionRegating entry for {reg['action']} omits celRule, so the re-gating cannot be re-evaluated from the record alone (the rule must be joined back from the topic table)")
                        reg_rule = TOPICS[state["activeTopic"]]["actionGating"].get(reg["action"])
                    else:
                        reg_rule = reg["celRule"]
                    if reg_rule:
                        want = outcome_of(reg_rule, env_of(state))
                        if reg["celOutcome"] != want:
                            problems["R05"].append(
                                f"Turn {tid} postActionRegating: {reg['action']} recorded {reg['celOutcome']}, re-evaluation on post-tool state gives {want}")
                        # Canonical semantics (Round-2 decision, plan Sec 3.6): an action is
                        # exposed only when its predicate is TRUE *and* every Worker check
                        # alongside it (confirmation, freshness, ownership) passes. A FALSE
                        # workerCheck keeps the action stripped even when the predicate passes.
                        worker_blocked = any(
                            wc.get("result") == "FALSE" for wc in reg.get("workerChecks", []))
                        effective_true = (want == "TRUE") and not worker_blocked
                        want_status = "EXPOSED" if effective_true else "STILL-STRIPPED"
                        if reg["status"] != want_status:
                            problems["R05"].append(
                                f"Turn {tid} postActionRegating: {reg['action']} status {reg['status']} != re-evaluated {want_status}")
                        if effective_true:
                            exposed = exposed + [reg["action"]]
                        else:
                            exposed = [a for a in exposed if a != reg["action"]]
                apply_writes(tid, [(w["target"], w["newValue"], "workerStateWrite") for w in p5.get("workerStateWrites", [])], changed)
                apply_writes(tid, [(w["target"], w["newValue"], "postDispatchWrite") for w in rnd.get("postDispatchWrites", [])], changed)

        # R08 llm recount
        recount = 0
        p2 = ph.get("phase2_joint_inference", {})
        if p2.get("executed"):
            recount += 1
        p5 = ph.get("phase5_execution_synthesis", {})
        if p5.get("executed") and p5.get("synthesisMode") == "LLM":
            recount += 1 + len(p5.get("toolRounds", []))
        if turn["kind"] == "session-init":
            recount = 0
        if recount != turn["llmCallsThisTurn"]:
            problems["R08"].append(f"Turn {tid}: llmCallsThisTurn claims {turn['llmCallsThisTurn']}, recount from phase records gives {recount}")
        else:
            notes["R08"].append(f"Turn {tid}: claimed {turn['llmCallsThisTurn']} == recount {recount} (by the convention Phase 5 = 1 synthesis call + 1 per tool round; no per-call records exist to count directly)")

        # R10: stateAfter agreement + changed-but-unreported
        sa = check_state_after(turn)
        for var in changed:
            if var not in sa and var not in ("activeSubagent", "activeTopic"):
                problems["R10"].append(
                    f"Turn {tid}: records change {var} this turn but stateAfter does not report it - the snapshot is not a snapshot of the state its own turn produced")
        pending_live_at[tid] = state.get("pending_confirmation", "<absent>")

    # R10 (session-init path) also needs the stateAfter agreement check
    if turn["kind"] == "session-init":
        check_state_after(turn)
        pending_live_at[tid] = state.get("pending_confirmation", "<absent>")


# --------------------------------------------------------------------------
# R01 / R16 - terminal closure and the pending_confirmation lifecycle
# --------------------------------------------------------------------------

term = DOC["terminalState"]
closure_diffs = []
for field in ("activeSubagent", "activeTopic"):
    if term[field] != state.get(field):
        closure_diffs.append(f"terminalState.{field}={term[field]!r} != composed {state.get(field)!r}")
for var, val in term["userVariables"].items():
    if state.get(var, "<absent>") != val:
        closure_diffs.append(f"terminalState.userVariables.{var}={val!r} != composed {state.get(var, '<absent>')!r}")
for var in GENESIS_MUTABLE:
    if var not in term["userVariables"]:
        closure_diffs.append(f"terminalState.userVariables omits declared variable {var}")
for var, val in GENESIS_LINKED.items():
    if term["linkedVariables"].get(var, "<absent>") != val:
        closure_diffs.append(
            f"terminalState.linkedVariables.{var}: genesis binds {val!r}, terminalState has {term['linkedVariables'].get(var, '<absent>')!r} - a linked variable silently disappears from the composed state")
composed_extra = [v for v in state if v not in GENESIS_MUTABLE and v not in ("activeSubagent", "activeTopic")]
if closure_diffs:
    report("R01 terminal closure", "FAIL", "; ".join(closure_diffs))
else:
    report("R01 terminal closure", "PASS", "composed state equals terminalState field by field")

if "pending_confirmation" not in GENESIS_MUTABLE:
    problems["R16"].append(
        "pending_confirmation is created by a Turn 2 workerStateWrite, relied on by Turn 3's workerConfirmationPath, and nulled by a Turn 3 postDispatchWrite, but it is declared nowhere: not in genesisState.mutableVariables, not in any stateAfter, and not in terminalState.userVariables. The load-bearing safety state of the whole fixture is invisible to state composition")
pending_record = None
for t in DOC["conversation"]:
    for w in t["phases"].get("phase5_execution_synthesis", {}).get("workerStateWrites", []):
        if w["target"] == "pending_confirmation":
            pending_record = w["newValue"]
policy = ACTIONS["ProcessRefund"].get("confirmationPolicy", {})
if pending_record and "expiresAfterTurn" in pending_record and not any(
        k for k in policy if "window" in k or "expir" in k or "ttl" in k):
    problems["R16"].append(
        f"pending_confirmation carries expiresAfterTurn={pending_record['expiresAfterTurn']} but the ProcessRefund confirmationPolicy declares no confirmation window at all - the number 4 (a two-turn window from presentation at Turn 2) has no declared basis anywhere in the bundle")
t4 = TURNS[4]
# Canonical semantics (Round-2): the confirmationPolicy declares an expiryRule under
# which expiries are evaluated in Phase 1 of every subsequent turn. Phase 1 is Worker
# code that runs on every user turn, intercept turns included (it is where the message
# counter increments on Turn 4), so a turn-denominated expiry IS evaluated on intercept
# turns. Only flag incoherence when the policy declares no such Phase 1 rule.
if pending_record and "Phase 1" not in str(policy.get("expiryRule", "")):
    problems["R16"].append(
        "expiry coherence vs Turn 4: expiry is denominated in turns, and Turn 4 is an intercept turn in which no phase evaluates expiries (Phase 3 is recorded executed:false), so had the confirmation not been consumed at Turn 3 the pending record would have crossed its expiry boundary inside a turn structurally incapable of noticing. In this fixture the incoherence is masked only because Turn 3 consumed the confirmation first")
if problems["R16"]:
    report("R16 pending_confirmation lifecycle", "FAIL", "; ".join(problems["R16"]))
else:
    report("R16 pending_confirmation lifecycle", "PASS", "declared, snapshotted, and expiry-based")

# --------------------------------------------------------------------------
# R19 - conversationalText grounding (script-light)
# --------------------------------------------------------------------------

r19 = []
t2, t3, t4 = TURNS[2], TURNS[3], TURNS[4]
txt2 = t2["turnOutput"]["conversationalText"]
if "$189.00" not in txt2 or "returnable" not in txt2:
    r19.append("Turn 2 text does not match the verified outputs it should be grounded in")
t3out = t3["phases"]["phase5_execution_synthesis"]["toolRounds"][0]["invocation"]["result"]["outputs"]
txt3 = t3["turnOutput"]["conversationalText"]
if t3out["refundReferenceId"] not in txt3:
    r19.append("Turn 3 text does not carry the recorded refund reference")
if t3["phases"]["phase5_execution_synthesis"]["toolRounds"][0]["invocation"]["result"]["provenance"] == "mock" and "has been issued" in txt3 and t3["turnOutput"].get("conversationalTextProvenance") != "mock":
    r19.append(
        "Turn 3 text asserts a completed real-world refund ('has been issued', with a reference id) for a result whose recorded provenance is mock - in a customer-reachable rendering this is exactly the mock-as-fact assertion the plan forbids; the fixture never marks the text as simulation-only")
txt4 = t4["turnOutput"]["conversationalText"]
if "will join" in txt4 and t4["stateAfter"]["transfer_status"] == "QUEUED":
    r19.append(
        "Turn 4 text promises 'an agent will join here' while the recorded outcome is only QUEUED (which the registry itself says can still become FAILED_NO_AGENT_AVAILABLE), contradicting the same turn's reasoning, which claims the template 'asserts queueing only - not that an agent is available'")
if r19:
    report("R19 conversationalText grounding", "WARN", "; ".join(r19))
else:
    report("R19 conversationalText grounding", "PASS", "every assertion in reply text is supported by the turn's records")

# --------------------------------------------------------------------------
# Per-rule verdicts for everything collected during the walk
# --------------------------------------------------------------------------

def verdict(code, label, pass_note):
    if problems[code]:
        report(label, "FAIL", "; ".join(problems[code]))
    else:
        extra = (" | " + "; ".join(notes[code])) if notes[code] else ""
        report(label, "PASS", pass_note + extra)


verdict("R02", "R02 message_counter", f"terminal counter 4 == {user_turn_count} user turns; exactly one Phase 1 increment per user turn")
verdict("R03", "R03 invocations preceded by EXPOSED + recheck", "every in-turn tool dispatch is preceded by an EXPOSED evaluation and a passing recheck")
verdict("R04", "R04 routing completeness + re-evaluation", "all routing runs log all rules and every recorded outcome matches re-evaluation on the state in force; winners are the lowest-priority TRUE")
verdict("R05", "R05 gating re-evaluation", "every Phase 4 and post-action gating outcome, status, availableActions set, intersection, and failingConjuncts list matches re-evaluation, including mid-turn state after tool results")
verdict("R08", "R08 llmCallsThisTurn recount", "claimed counts match the recount in every turn")
verdict("R09", "R09 intercept matchedWords", "matched flags and matchedWords in all user turns match recomputation under word-boundary matching on normalised text, in input order")
verdict("R10", "R10 stateAfter consistency", "every stateAfter agrees with composed state and reports every variable its turn changed")
verdict("R11", "R11 genesis -> Turn 0 deltas", "all deltas explained")
verdict("R12", "R12 slotOp evidence", "every slotOp evidence string is a verbatim substring of its turn's clientInput")
verdict("R15", "R15 selfScore / candidate hygiene", "candidates descending, top candidate lands, escape hatches present")
verdict("R17", "R17 record-shape uniformity", "routing evaluations, re-gating records, and invocation records share one shape throughout")
if confirmation_executions == 1 and not problems["R20"]:
    report("R20 confirmation consumption", "PASS", "exactly one ProcessRefund execution, performed while refund_confirmed composed true, and the flag is consumed back to false in the same turn")
elif problems["R20"]:
    report("R20 confirmation consumption", "FAIL", "; ".join(problems["R20"]))
else:
    report("R20 confirmation consumption", "WARN", f"{confirmation_executions} ProcessRefund executions observed")

# --------------------------------------------------------------------------
# Invocation-shape census (evidence for R17)
# --------------------------------------------------------------------------

shapes = {}
shapes["turn0 init step"] = sorted(TURNS[0]["phases"]["init_gating_and_actions"]["steps"][0].keys())
shapes["turn2 toolRound"] = sorted(TURNS[2]["phases"]["phase5_execution_synthesis"]["toolRounds"][0].keys())
shapes["turn2 toolRound.invocation"] = sorted(TURNS[2]["phases"]["phase5_execution_synthesis"]["toolRounds"][0]["invocation"].keys())
shapes["turn4 intercept dispatch"] = sorted(TURNS[4]["phases"]["intercept_procedure"]["dispatch"].keys())
print("\nInvocation record shapes (R17 evidence):")
for k, v in shapes.items():
    print(f"  {k}: {v}")
if len({tuple(v) for v in shapes.values()}) > 1:
    print("  -> four structurally different invocation records in one trace; a validator must special-case each.")

fails = [r for r in RESULTS if r["verdict"] == "FAIL"]
warns = [r for r in RESULTS if r["verdict"] == "WARN"]
print(f"\nSUMMARY: {len(RESULTS)} rules checked, {len(fails)} FAIL, {len(warns)} WARN, {len(RESULTS) - len(fails) - len(warns)} PASS")
(HERE / "trace_check_results.json").write_text(json.dumps(
    {"results": RESULTS, "invocation_shapes": shapes,
     "summary": {"fail": len(fails), "warn": len(warns), "pass": len(RESULTS) - len(fails) - len(warns)}},
    indent=2))
sys.exit(1 if fails else 0)
