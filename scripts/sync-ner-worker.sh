#!/usr/bin/env bash
# Keep the dedicated NER worker's copied engine modules in sync with cli/.
set -euo pipefail
cd "$(dirname "$0")/.."
for file in onnx-ner.ts local-ner-config.ts ner_engine.wasm ner-tokenizer.json; do
  cp "cli/$file" "ner-worker/src/$file"
done
echo "synced cli -> ner-worker/src"
