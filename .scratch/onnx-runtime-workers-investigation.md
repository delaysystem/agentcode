# ONNX Runtime on Cloudflare Workers - investigation (2026-11-20)

## Question
Can ONNX Runtime (ORT) Web / transformers.js run inside a Cloudflare Worker to
serve the tiny NER model locally, replacing the Workers AI Llama call?

## Answer
Not with the stock ORT Web loader. Two independent runtime requirements are
unavailable in Workers, and both were reproduced against real `workerd`.

### Blocker 1: ORT dynamically imports its WASM glue module
In the installed `onnxruntime-web@1.31.0-dev.20260914-8d85527a0`
(`node_modules/onnxruntime-web/dist/ort.all.mjs`):

- `:25850` `dynamicImportDefault = async (url) => (await import(url)).default`
- `:25891` `return [..., await dynamicImportDefault(url)]`
- `:25871-25888` `importWasmModule()` resolves `ort-wasm-simd-threaded.jsep.mjs`
  from `env.wasm.wasmPaths` / script URL.

Workers cannot dynamically `import()` a remote URL, a `data:` URL, or a
`blob:` URL (all three probed in a real Worker in `agentcode/.scratch/...`).
transformers.js tries to work around this by fetching the glue and calling
`URL.createObjectURL()`, but `URL.createObjectURL()` is **not implemented** in
Workers (probed: `Error: URL.createObjectURL() is not implemented`).

### Blocker 2: ORT compiles WASM from bytes at runtime
Real `workerd` probe (static import of a 1.44 MB `.wasm`, plus a byte fetch):

```
static import -> [object WebAssembly.Module], new WebAssembly.Instance(mod,{}) works
WebAssembly.instantiate(arrayBuffer, {}) ->
  CompileError: Wasm code generation disallowed by embedder
new WebAssembly.Module(arrayBuffer) ->
  CompileError: Wasm code generation disallowed by embedder
```

Cloudflare's own Wasm docs state `WebAssembly.instantiate()` supports only
**pre-compiled modules**. ORT's Emscripten glue compiles the 28 MB
`ort-wasm-simd-threaded.jsep.wasm` from bytes, so even with the glue import
patched, the compile step fails.

## What DOES work on Workers
Statically imported `.wasm` files are compiled by Wrangler at build time into a
`WebAssembly.Module`; `new WebAssembly.Instance(module, imports)` runs in the
Worker. This is exactly the pattern used by `n-cel/src/index.ts:95-122` with
`cel_engine.wasm`, and it was confirmed live in the probe.

## Viable options
1. **Precompiled Rust/WASM inference engine (recommended).** Compile a small
   ONNX-capable inference crate to `wasm32-unknown-unknown`, import the `.wasm`
   statically (n-cel pattern), and load model weights as *data* from R2 at
   runtime. Candidates to evaluate: `tract-onnx` (pure Rust ONNX inference),
   `rten`, `candle` with the wasm target. No byte-compiled code, so both
   blockers disappear. Cost: a real build/pipeline and tokenizer work.
2. **Vendor-patch ORT glue.** Replace `dynamicImportDefault` with a static
   import and patch every `WebAssembly.instantiate(bytes,…)` call to use a
   build-time-compiled Module. Technically conceivable with a 46 KB generated
   Emscripten glue, but extremely fragile and high maintenance - not advised.
3. **Stay with the current design.** Rule-based in-Worker NER + Llama fail
   closed, which is already deployed and >400x faster on the fast path.

## Model sizes for reference (live Hugging Face catalog)
- `onnx-community/TinyBERT-finetuned-NER-ONNX` int8: 14.5 MB, 4L/312D,
  CoNLL-03 - best fit for a 128 MB isolate; measured ~4.6 ms / ~23.4 ms
  (short / 600 chars) on native CPU. Cased.
- `onnx-community/distilbert-base-uncased-finetuned-conll03-english-ONNX`
  int8: 66.9 MB (uncased).
- `onnx-community/bert-base-NER-uncased-ONNX` int8: 109.7 MB (uncased).
- No small English uncased ONNX NER export found.

## Conclusion
Stock ONNX Runtime Web cannot be loaded in a Cloudflare Worker. If a local
transformer NER is ever needed, build it as a statically compiled WASM module
(option 1), not via ORT Web. For the current lowercase requirement, the
deployed additive rule/gazetteer layers already avoid the problem without a
new inference stack.
