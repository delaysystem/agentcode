#!/usr/bin/env bash
# Build the in-Worker ONNX NER engine. Requires rustup target wasm32-unknown-unknown.
set -euo pipefail
cd "$(dirname "$0")/.."
cargo build --manifest-path crates/ner_engine/Cargo.toml --target wasm32-unknown-unknown --release
cp crates/ner_engine/target/wasm32-unknown-unknown/release/ner_engine.wasm cli/ner_engine.wasm
echo "built cli/ner_engine.wasm"
