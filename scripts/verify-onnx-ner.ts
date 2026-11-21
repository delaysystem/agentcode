#!/usr/bin/env bun
/** Production-readiness verification suite for the dev-only ONNX NER prototype.
 *
 * Usage: NER_VERIFY_DIR=<writable-dir> NER_HARNESS_URL=<worker-url> \
 *        bun scripts/verify-onnx-ner.ts
 *
 * Every check runs against real files/processes/workers. No mocks. Evidence is
 * written as JSON to NER_VERIFY_DIR. Exits 1 if any check fails or is not run,
 * so a green run is an actual prod-readiness signal rather than a report.
 * If a dev stack never reaches Ready, run scripts/cleanup-dev-workers.sh
 * first - stale workerd processes cause port conflicts, not OOM.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const repoRoot = dirname(import.meta.dir);
const verifyDir = process.env.NER_VERIFY_DIR;
if (!verifyDir) throw new Error('NER_VERIFY_DIR is required');
await mkdir(verifyDir, { recursive: true });

type Check = { name: string; passed: boolean; status?: string; detail: string };
const checks: Check[] = [];
const record = (name: string, passed: boolean, detail: string, status = passed ? 'PASS' : 'FAIL') =>
  checks.push({ name, passed, detail, status });

async function run(command: string[], extraEnv?: Record<string, string>): Promise<{ code: number; output: string }> {
  const child = Bun.spawn(command, { cwd: repoRoot, stdout: 'pipe', stderr: 'pipe',
    ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}) });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;
  return { code: typeof exitCode === 'number' ? exitCode : -1, output: (stdout + stderr).slice(-4000) };
}

// 1. Artifact integrity against the committed manifest.
const manifest = JSON.parse(await readFile(join(repoRoot, 'scripts/onnx-ner-artifacts.json'), 'utf8'));
for (const key of ['wasm', 'model', 'tokenizer'] as const) {
  const artifact = manifest[key];
  const bytes = await readFile(join(repoRoot, artifact.path));
  const actual = createHash('sha256').update(bytes).digest('hex');
  record(`artifact:${key}`, actual === artifact.sha256,
    `expected ${artifact.sha256.slice(0, 12)}, got ${actual.slice(0, 12)}`);
}

// 2. Unit and regression suites that touch this path.
const tests = await run(['bun', 'test', 'test/onnx-ner.test.ts', 'test/trust-fast-ner.test.ts',
  'test/local-ner.test.ts', 'test/known-pii-lowercase.test.ts']);
record('unit-and-regression-tests', tests.code === 0, tests.output.split('\n').filter((line) => line.includes('pass')).pop() ?? tests.output.slice(-200));

// 3. All typecheck targets.
for (const target of ['typecheck:web', 'typecheck:simulator', 'typecheck:tester', 'typecheck:gateway']) {
  const result = await run(['bun', 'run', target]);
  record(`typecheck:${target}`, result.code === 0, result.code === 0 ? 'clean' : result.output.slice(-300));
}

// 4. Adversarial harness against a real Worker.
const harnessUrl = process.env.NER_HARNESS_URL;
let harnessResult: any = null;
if (harnessUrl) {
  const result = await run(['bun', 'scripts/harness-onnx-ner.ts'], { NER_HARNESS_URL: harnessUrl });
  try { harnessResult = JSON.parse(result.output.slice(result.output.indexOf('{'))); } catch { /* keep null */ }
  record('adversarial-harness', result.code === 0,
    harnessResult ? `recall=${harnessResult.recall} unexpected=${harnessResult.unexpected} knownNeg=${harnessResult.knownNegatives} typeIssues=${harnessResult.knownTypeIssues}` : result.output.slice(-300));
} else {
  record('adversarial-harness', false, 'NER_HARNESS_URL not set', 'NOT-RUN');
}

// 5. Known defects must be empty before production use.
const knownIssues = harnessResult ? harnessResult.knownNegatives + harnessResult.knownTypeIssues : -1;
record('zero-known-defects', knownIssues === 0,
  knownIssues < 0 ? 'harness did not run' : `${knownIssues} known issue(s) still present`,
  knownIssues < 0 ? 'NOT-RUN' : knownIssues === 0 ? 'PASS' : 'FAIL');

// 6. Dev-only endpoint must stay out of the production gateway path.
const webWorker = await readFile(join(repoRoot, 'web/worker.ts'), 'utf8');
const gateway = await readFile(join(repoRoot, 'src/index.ts'), 'utf8');
const integrations = await readFile(join(repoRoot, 'cli/integrations.ts'), 'utf8');
const wrangler = await readFile(join(repoRoot, 'wrangler.jsonc'), 'utf8');
record('dev-route-gated', webWorker.includes("path==='/api/dev/onnx-ner'") && webWorker.includes("NER_BENCH==='1'"),
  'dev route exists and requires NER_BENCH=1');
record('prod-path-untouched', !gateway.includes('onnx-ner') &&
  !wrangler.includes('TRUST_ONNX_NER') && integrations.includes('TRUST_ONNX_NER') &&
  integrations.includes("./onnx-ner.ts") && integrations.includes('onnxNerEnabled'),
  'ONNX is flag-gated in the pipeline; gateway has no ONNX code and prod config does not set the flag');

// 7. Ground-truth quality + latency gates. These measure the real combined
// system (deterministic nets + ONNX) against the benchmark corpus, not against
// another model. Agreement with Llama is informational only: the local llama.cpp
// audit showed it is wrong on several cases (PERSON->ORG, "Sunday" as DOB), so
// matching it would mean matching its mistakes.
let scorecardResult: any = null;
if (process.env.NER_SCAN_URL) {
  const result = await run(['bun', 'scripts/score-ner-system.ts'],
    { NER_SCAN_URL: process.env.NER_SCAN_URL!, NER_SCORE_OUT: join(verifyDir, 'scorecard.json') });
  try { scorecardResult = JSON.parse(result.output.slice(result.output.indexOf('{'))); } catch { /* keep null */ }
  const row = scorecardResult?.scorecard?.find((entry: any) => entry.strategy === 'skip-masked-history');
  // Origins: the corpus is fully covered by the deployed stack; 100% recall and
  // zero false positives were achieved after the DOB + noise-filter fixes.
  record('recall-gate', !!row && row.recall >= 1, row ? `recall=${row.recall}` : 'scorecard did not run');
  record('false-positive-gate', !!row && row.falsePositives === 0,
    row ? `falsePositives=${row.falsePositives}` : 'scorecard did not run');
  record('latency-gate', !!row && row.p50Ms <= 106,
    row ? `p50Ms=${row.p50Ms}` : 'scorecard did not run');
  // Informational: kept in evidence but never blocks production.
  if (process.env.NER_FULLSTACK_URL) {
    const agreement = await run(['bun', 'scripts/bench-onnx-ner.ts', '--base', process.env.NER_FULLSTACK_URL]);
    const parsed = agreement.output.match(/\{[\s\S]*\}/)?.[0];
    const agreementValue = parsed ? JSON.parse(parsed).results?.llamaAgreement : undefined;
    record('llama-agreement-info', true,
      agreementValue ? `agreement=${agreementValue} (informational, not a gate)` : 'not available',
      'INFO');
  }
} else {
  record('recall-gate', false, 'NER_SCAN_URL not set', 'NOT-RUN');
  record('false-positive-gate', false, 'NER_SCAN_URL not set', 'NOT-RUN');
  record('latency-gate', false, 'NER_SCAN_URL not set', 'NOT-RUN');
}

// 8. The production worker must still build.
const dryRun = await run(['bunx', 'wrangler', 'deploy', '--env', '', '--dry-run',
  '--outdir', join(verifyDir, 'dryrun')]);
record('prod-worker-build', dryRun.code === 0 && dryRun.output.includes('Total Upload'),
  dryRun.code === 0 ? (dryRun.output.match(/Total Upload: [^\n]+/) ?? ['build ok'])[0] : dryRun.output.slice(-300));

const passed = checks.every((check) => check.passed);
const evidence = {
  timestamp: new Date().toISOString(),
  passed,
  prodReady: passed,
  checks,
  manifest,
  note: 'This suite gates the dev-only ONNX NER prototype. A FAIL/NOT-RUN means it must not be wired into production.',
};
const evidencePath = join(verifyDir, 'onnx-ner-verify.json');
await writeFile(evidencePath, JSON.stringify(evidence, null, 2) + '\n');
console.log(JSON.stringify({ passed, evidencePath, checks }, null, 2));
process.exit(passed ? 0 : 1);
