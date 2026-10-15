#!/usr/bin/env bash
# Run agents-example-3/yes.agent through the curl gateway with the message
# "search for john and louie", answering console stubs with canned LMS data.
# Self-contained: boots a local panel (staging test-login) + gateway, mints a
# token, runs the flow, prints the reply and the total run time.
#
# Usage: yes-agent-search.sh [--slowest] [--keep] [--legacy] [--provider name] [--message "..."] [--reuse panel_port:gw_port:secret]
#   --slowest  after the run, print the execution trace ordered slowest-first
#              (server model calls + client request round trips)
#   --legacy   send callSaving:false (legacy 5-call path, optimizations off)
#   --provider reasoning provider for the gateway: google (default), groq, workers-ai
#   --workers-model Workers AI model id (with --provider workers-ai)
#   --keep     leave panel/gateway running and print the token + session id
#   --reuse    skip boot; use an already-running panel+gateway pair
set -euo pipefail

SLOWEST=0; KEEP=0; LEGACY=0; REUSE=""; MESSAGE="search for john and louie"; PROVIDER="google"; WORKERS_MODEL=""
while [ $# -gt 0 ]; do
  case "$1" in
    --slowest) SLOWEST=1; shift ;;
    --legacy) LEGACY=1; shift ;;
    --provider) PROVIDER="$2"; shift 2 ;;
    --workers-model) WORKERS_MODEL="$2"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --message) MESSAGE="$2"; shift 2 ;;
    --reuse) REUSE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
for bin in jq curl openssl bun; do command -v $bin >/dev/null || { echo "missing: $bin" >&2; exit 2; }; done

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT="$(cd "$SCRIPT_DIR/.." && pwd)"
ROOT="$(cd "$PROJECT/.." && pwd)"
# Pick two free ports: stale workerd orphans can squat on fixed ports in ways
# that are invisible to ss from another network namespace. Selection happens
# just before spawning (see pick_ports) because migrations take minutes.
port_free() { ! (echo > /dev/tcp/127.0.0.1/"$1") 2>/dev/null; }
PANEL_PORT=8891; GW_PORT=8892
pick_ports() {
  for _ in $(seq 1 20); do
    if port_free "$PANEL_PORT" && port_free "$GW_PORT"; then break; fi
    PANEL_PORT=$((PANEL_PORT + 2)); GW_PORT=$((GW_PORT + 2))
  done
  port_free "$PANEL_PORT" && port_free "$GW_PORT" || { echo "no free ports" >&2; exit 1; }
  PANEL="http://127.0.0.1:$PANEL_PORT"; GW="http://127.0.0.1:$GW_PORT"
  echo "using ports: panel=$PANEL_PORT gateway=$GW_PORT"
}
sweep_ports() {
  pkill -9 -f "por[t] $PANEL_PORT" 2>/dev/null || true
  pkill -9 -f "por[t] $GW_PORT" 2>/dev/null || true
  pkill -9 -f "entry=127.0.0.1:${PANEL_PORT:0:3}[${PANEL_PORT:3:1}]" 2>/dev/null || true
  pkill -9 -f "entry=127.0.0.1:${GW_PORT:0:3}[${GW_PORT:3:1}]" 2>/dev/null || true
  sleep 1
}
TMP="$(mktemp -d /tmp/yes-agent-search-XXXXXX)"
TRACE="$TMP/client-trace.tsv"
TEST_SECRET="$(openssl rand -hex 24)"

cleanup() {
  [ "$KEEP" = 1 ] && return 0
  [ -n "$REUSE" ] && return 0
  kill "$PANEL_PID" "$GW_PID" 2>/dev/null || true
  sleep 1
  pkill -9 -f "por[t] $PANEL_PORT" 2>/dev/null || true
  pkill -9 -f "por[t] $GW_PORT" 2>/dev/null || true
  pkill -9 -f "entry=127.0.0.1:${PANEL_PORT:0:3}[${PANEL_PORT:3:1}]" 2>/dev/null || true
  pkill -9 -f "entry=127.0.0.1:${GW_PORT:0:3}[${GW_PORT:3:1}]" 2>/dev/null || true
}
trap cleanup EXIT

# --- canned console-stub answers (extra keys allowed via allowExtraOutputKeys)
cat > "$TMP/stub-course.json" <<'EOF'
{
  "__action_execution_status__": "success",
  "category": "Finance",
  "courseCode": "COURSE-0012",
  "courseId": "a00i8000003eZN7AAM",
  "courseTitle": "math",
  "deliveryFormat": "Hybrid",
  "description": "hh",
  "durationHours": 7,
  "resultSummary": "Here are the details for the course \"math\":\n• Title: math\n• Category: Finance\n• Course Code: COURSE-0012\n• Delivery Format: Hybrid\n• Duration: 7 hours\n• Description: hh",
  "resultsFound": true,
  "__tool_idx__": "94066582",
  "__supports_result_display__": true
}
EOF
cat > "$TMP/stub-students-john.json" <<'EOF'
{
  "__action_execution_status__": "success",
  "company": "Acme Corporation",
  "email": "sarah.johnson@acmecorp.com",
  "resultSummary": "Found 3 students matching \"john\":\n\n• Name: Sarah Johnson\n• Email: sarah.johnson@acmecorp.com\n• Company: Acme Corporation\n• Role: Chief Operating Officer\n• Status: Active\n\n• Name: john porm\n• Email: rumor-squeak-gonad@duck.com\n• Company: xcbv\n• Role: N/A\n• Status: Active\n\n• Name: louie smith\n• Email: ditzy-glue-elevate@duck.com\n• Company: johnsopn\n• Role: Director\n• Status: Prospect",
  "resultsFound": true,
  "role": "Chief Operating Officer",
  "status": "Active",
  "studentId": "a02i8000002L3JbAAK",
  "studentName": "Sarah Johnson",
  "__tool_idx__": "b4aed4d0",
  "__supports_result_display__": true
}
EOF
cat > "$TMP/stub-student-louie.json" <<'EOF'
{
  "__action_execution_status__": "success",
  "company": "johnsopn",
  "email": "ditzy-glue-elevate@duck.com",
  "resultSummary": "Here are the details for student \"louie smith\":\n• Name: louie smith\n• Email: ditzy-glue-elevate@duck.com\n• Company: johnsopn\n• Role: Director\n• Status: Prospect",
  "resultsFound": true,
  "role": "Director",
  "status": "Prospect",
  "studentId": "a02i8000002MVNNAA4",
  "studentName": "louie smith",
  "__tool_idx__": "1ec4dd8e",
  "__supports_result_display__": true
}
EOF

# --- boot panel + gateway (or reuse a live pair)
if [ -n "$REUSE" ]; then
  PANEL_PORT="$(printf '%s' "$REUSE" | cut -d: -f1)"
  GW_PORT="$(printf '%s' "$REUSE" | cut -d: -f2)"
  TEST_SECRET="$(printf '%s' "$REUSE" | cut -d: -f3)"
  PANEL="http://127.0.0.1:$PANEL_PORT"; GW="http://127.0.0.1:$GW_PORT"
  PANEL_PID=""; GW_PID=""
  echo "reusing panel=$PANEL_PORT gateway=$GW_PORT"
else
write_panel_config() {
cat > "$TMP/wrangler.panel.jsonc" <<EOF
{
  "name": "tubot-new-panel-yes-agent-test",
  "main": "$ROOT/tubot-new-panel/worker/index.ts",
  "compatibility_date": "2026-09-25",
  "compatibility_flags": ["nodejs_compat"],
  "assets": { "directory": "$ROOT/tubot-new-panel/dist", "binding": "ASSETS" },
  "d1_databases": [{ "binding": "DB", "database_name": "agent-dashboard-db-local", "database_id": "00000000-0000-0000-0000-000000000002", "migrations_dir": "$ROOT/tubot-new-panel/migrations", "migrations_table": "tubot_new_panel_migrations" }],
  "durable_objects": { "bindings": [{ "name": "PanelServer", "class_name": "PanelServer" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["PanelServer"] }],
  "vars": {
    "ENVIRONMENT": "staging",
    "KINDE_ISSUER_URL": "https://tubot.kinde.com",
    "KINDE_SITE_URL": "$PANEL",
    "KINDE_POST_LOGOUT_REDIRECT_URL": "$PANEL",
    "KINDE_POST_LOGIN_REDIRECT_URL": "$PANEL"
  }
}
EOF
}
pick_ports; sweep_ports; write_panel_config
mkdir -p "$TMP/panel-state" "$TMP/gw-state"
(cd "$ROOT/tubot-new-panel" && bunx wrangler d1 migrations apply DB --local --config "$TMP/wrangler.panel.jsonc" --persist-to "$TMP/panel-state" >/dev/null)
(cd "$PROJECT" && bunx wrangler d1 migrations apply STATE --local --config "$PROJECT/wrangler.jsonc" --persist-to "$TMP/gw-state" >/dev/null)
# Migrations take minutes; re-verify ports immediately before spawning.
if ! port_free "$PANEL_PORT" || ! port_free "$GW_PORT"; then
  PANEL_PORT=$((PANEL_PORT + 2)); GW_PORT=$((GW_PORT + 2))
  pick_ports; sweep_ports; write_panel_config
fi
(cd "$ROOT/tubot-new-panel" && bunx wrangler dev --config "$TMP/wrangler.panel.jsonc" --port "$PANEL_PORT" --ip 127.0.0.1 --inspector-port "$((PANEL_PORT+10000))" --persist-to "$TMP/panel-state" \
  --var "TEST_AUTH_SECRET:$TEST_SECRET" --var "SESSION_SECRET:$(openssl rand -hex 32)" \
  --var "KINDE_CLIENT_ID:yes-agent-test" --var "KINDE_CLIENT_SECRET:yes-agent-test" >"$TMP/panel.log" 2>&1 &
  echo $! > "$TMP/panel.pid")
(cd "$PROJECT" && bun run gateway:dev -- --port "$GW_PORT" --ip 127.0.0.1 --inspector-port "$((GW_PORT+10000))" --persist-to "$TMP/gw-state" \
  --var "PANEL_BASE_URL:$PANEL" --var "GATEWAY_PROVIDER:$PROVIDER" ${WORKERS_MODEL:+--var WORKERS_AI_MODEL:$WORKERS_MODEL} >"$TMP/gateway.log" 2>&1 &
  echo $! > "$TMP/gw.pid")
PANEL_PID="$(cat "$TMP/panel.pid")"; GW_PID="$(cat "$TMP/gw.pid")"
fi
wait_for() { for _ in $(seq 1 150); do curl -s -m 3 -o /dev/null "$1" && return 0; sleep 1; done; echo "timeout: $1" >&2; exit 1; }
wait_for "$PANEL/api/auth/me"
wait_for "$GW/health"

TOKEN="$(curl -s -X POST "$PANEL/api/auth/test-login" -H 'Content-Type: application/json' \
  -d "{\"test_secret\":\"$TEST_SECRET\",\"user_id\":\"yes_user\",\"team_id\":\"yes-team\",\"scope\":\"read write\"}" | jq -r .access_token)"
[ -n "$TOKEN" ] && [ "$TOKEN" != null ] || { echo "test-login failed" >&2; exit 1; }

IDEM() { printf 'sha256:'; openssl rand -hex 32; }
# gw_call <label> <method> <path> [body-file] -> prints body; records timing
gw_call() {
  local label="$1" method="$2" path="$3" body="${4:-}"
  local args=(-s -m 300 -w '\n%{time_total}' -X "$method" "$GW$path"
    -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json')
  [ -n "$body" ] && args+=(-H "Idempotency-Key: $(IDEM)" --data-binary "@$body")
  local out; out="$(curl "${args[@]}")"
  local secs; secs="$(printf '%s' "$out" | tail -n 1)"
  printf '%s\t%s\n' "$label" "$secs" >> "$TRACE"
  printf '%s' "$out" | head -n -1
}

echo "== create yes.agent session (console + mockWait) =="
# Gateway-alone topology: no Laya or Trust Layer workers, so opt out of
# protection RPC explicitly; new sessions default to protection on.
jq -n --arg script "agents-example-3/yes.agent" \
  '{agentScript:$script,actionMode:"console",mockWait:true,subject:"yes-tester",channel:"curl",integrations:{inputPii:false,inputToxicity:false,outputPii:false,outputToxicity:false}}' > "$TMP/create.json"
CREATED="$(gw_call "create-session" POST /v1/sessions "$TMP/create.json")"
ID="$(printf '%s' "$CREATED" | jq -r .id)"
[ -n "$ID" ] && [ "$ID" != null ] || { echo "create failed: $CREATED" >&2; exit 1; }
echo "session: $ID"
# Stubs carry descriptive extra keys beyond resultSummary/resultsFound.
echo '{"allowExtraOutputKeys":true}' > "$TMP/patch.json"
curl -s -m 60 -X PATCH "$GW/v1/sessions/$ID" -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' --data-binary "@$TMP/patch.json" -o /dev/null

echo "== message: $MESSAGE =="
MSG_ID="msg-$(openssl rand -hex 8)"
jq -n --arg text "$MESSAGE" --arg id "$MSG_ID" --argjson legacy "$LEGACY" \
  '{id:$id,text:$text} + (if $legacy == 1 then {callSaving:false} else {} end)' > "$TMP/msg.json"
RUN_START="$(date +%s.%N)"
RESP="$(gw_call "message" POST "/v1/sessions/$ID/messages" "$TMP/msg.json")"
# One retry when the model picks an unexposed action (engine-supported flow).
if [ "$(printf '%s' "$RESP" | jq -r '.turn.failure // empty')" != "" ]; then
  echo "-- model misrouted, retrying once via retryOf"
  jq -n --arg text "$MESSAGE" --arg id "msg-$(openssl rand -hex 8)" --arg retryOf "$MSG_ID" --argjson legacy "$LEGACY" \
    '{id:$id,text:$text,retryOf:$retryOf} + (if $legacy == 1 then {callSaving:false} else {} end)' > "$TMP/msg.json"
  RESP="$(gw_call "message-retry" POST "/v1/sessions/$ID/messages" "$TMP/msg.json")"
fi
ROUND=0
while [ "$(printf '%s' "$RESP" | jq -r .sessionStatus)" = "AWAITING_STUB" ] && [ "$ROUND" -lt 8 ]; do
  ROUND=$((ROUND + 1))
  ACTION="$(printf '%s' "$RESP" | jq -r '.pendingAction.action // .pendingAction.target // "?"')"
  RAWQ="$(printf '%s' "$RESP" | jq -r '(.pendingAction.arguments.searchQuery // .pendingAction.arguments.query // .pendingAction.inputs.searchQuery // "") | tostring')"
  QUERY="$(printf '%s' "$RAWQ" | tr '[:upper:]' '[:lower:]')"
  PENDING="$(printf '%s' "$RESP" | jq -r .pendingAction.id)"
  STUB="$TMP/stub-students-john.json"
  case "$ACTION" in
    *[Cc]ourse*) STUB="$TMP/stub-course.json" ;;
    *[Ss]tudent*) case "$QUERY" in
      *louie*) STUB="$TMP/stub-student-louie.json" ;;
      *) STUB="$TMP/stub-students-john.json" ;;
    esac ;;
  esac
  echo "-- stub $ROUND: action=$ACTION query=\"$RAWQ\" pending=$PENDING -> $(basename "$STUB")"
  jq -n --arg pendingId "$PENDING" --slurpfile out "$STUB" \
    '{pendingId:$pendingId,output:$out[0]}' > "$TMP/cont.json"
  RESP="$(gw_call "continuation-$ROUND" POST "/v1/sessions/$ID/continuations" "$TMP/cont.json")"
done
RUN_END="$(date +%s.%N)"
ELAPSED="$(echo "$RUN_END $RUN_START" | awk '{printf "%.2f", $1 - $2}')"

STATUS="$(printf '%s' "$RESP" | jq -r .sessionStatus)"
echo "== final status: $STATUS (after $ROUND stub round(s)) =="
printf '%s' "$RESP" | jq -r '.turn.turnOutput.conversationalText // .turn.reply // "(no reply text)"'
printf '%s' "$RESP" | jq -r 'select(.turn.failure != null) | "== turn failure: \(.turn.failure | tostring | .[0:300])"'
echo "== run time: ${ELAPSED}s (message send through final turn) =="

if [ "$SLOWEST" = 1 ]; then
  echo "== execution trace, slowest first (server model calls) =="
  curl -s -m 60 "$GW/v1/sessions/$ID/turns?after=-1" -H "Authorization: Bearer $TOKEN" -o "$TMP/turns.json"
  jq -r '[.turns[]? | .turn as $t | ($t.modelCalls // [])[]
        | [.durationMs, "\($t.turnId // "?")", "\(.operation)", "\(.provider)/\(.model)", "\(.status)"]]
      | sort_by(.[0]) | reverse | .[]
      | "\(.[0])ms\tturn=\(.[1])\top=\(.[2])\t\(.[3])\t\(.[4])"' "$TMP/turns.json" | head -n 30
  echo "== logical model calls (SUCCESS) per turn =="
  jq -r '[.turns[]? | .turn | {turn: (.turnId // "?"), calls: ([(.modelCalls // [])[] | select(.status=="SUCCESS") | .operation])}] | .[] | "turn=\(.turn) logical-calls=\(.calls | length) [\(.calls | join(","))]"' "$TMP/turns.json"
  echo "-- full turns archived at $TMP/turns.json"
  echo "== turns by duration, slowest first =="
  curl -s -m 60 "$GW/v1/sessions/$ID/turns?after=-1" -H "Authorization: Bearer $TOKEN" \
    | jq -r '[.turns[]? | .turn | [.durationMs // 0, (.turnId // .id // "?")]]
      | sort_by(.[0]) | reverse | .[] | "\(.[0])ms\tturn=\(.[1])"' | head -n 15
  echo "== client request round trips, slowest first =="
  sort -t "$(printf '\t')" -k2 -rn "$TRACE" | head -n 15 | while IFS="$(printf '\t')" read -r label secs; do
    printf '%s\t%s\n' "$label" "${secs}s"
  done
fi

if [ "$KEEP" = 1 ]; then
  echo "== servers kept: PANEL=$PANEL GW=$GW TOKEN=$TOKEN SESSION=$ID (pids $PANEL_PID $GW_PID)"
  trap - EXIT
fi
