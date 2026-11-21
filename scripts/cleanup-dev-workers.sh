#!/usr/bin/env bash
# Remove orphaned local dev workers left by interrupted wrangler/miniflare runs.
# Symptoms of a stale worker: "bind(): Address already in use (os error 98)" or
# a dev stack that never reaches "Ready" and is mistaken for an OOM.
set -euo pipefail

before=$(pgrep -x workerd | wc -l || true)
# Kill dev parents first, otherwise workerd respawns immediately.
ps -eo pid=,comm=,args= | awk '$2 ~ /^(bun|node)$/ && ($0 ~ /wrangler/ || $0 ~ /start-integrations/) {print $1}' | xargs -r kill 2>/dev/null || true
sleep 2
pgrep -x workerd | xargs -r kill -9 2>/dev/null || true
sleep 1
after=$(pgrep -x workerd | wc -l || true)
echo "workerd processes: ${before} -> ${after}"
