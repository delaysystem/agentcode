import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const targetOrg = process.env.SF_TARGET_ORG;
if (!targetOrg) throw new Error("Set SF_TARGET_ORG to the authorized nonproduction Salesforce org alias.");

function runSf(args: string[]): any {
  const result = Bun.spawnSync(["sf", ...args, "--json"], {
    env: {
      ...process.env,
      SF_DISABLE_LOG_FILE: "true",
      SF_USE_GENERIC_UNIX_KEYCHAIN: "true",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  let parsed: any;
  try {
    parsed = JSON.parse(result.stdout.toString());
  } catch {
    throw new Error("Salesforce CLI returned an unreadable JSON response.");
  }
  if (result.exitCode !== 0 || parsed.status !== 0) {
    const reason = String(parsed.message ?? parsed.name ?? "Salesforce CLI request failed");
    throw new Error(`Salesforce CLI request failed (${reason.slice(0, 180)}).`);
  }
  return parsed.result;
}

const runId = `${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}_${randomUUID().slice(0, 8)}`;
const contacts = [];
for (const suffix of ["A", "B"]) {
  const email = `agentqa-${runId.toLowerCase()}-${suffix.toLowerCase()}@example.invalid`;
  const lastName = `AgentQA_${runId}_${suffix}`;
  const result = runSf([
    "data",
    "create",
    "record",
    "--target-org",
    targetOrg,
    "--sobject",
    "Contact",
    "--values",
    `FirstName=AgentQA LastName=${lastName} Email=${email}`,
  ]);
  if (!result.id) throw new Error("Salesforce CLI did not return a Contact id.");
  contacts.push({ id: result.id, email, lastName });
}

const ids = contacts.map(({ id }) => `'${id}'`).join(",");
const check = runSf([
  "data",
  "query",
  "--target-org",
  targetOrg,
  "--query",
  `SELECT Id FROM Contact WHERE Id IN (${ids})`,
]);
if (check.totalSize !== contacts.length) {
  throw new Error("Blind Salesforce CLI verification did not find every created Contact.");
}

const directory = import.meta.dir;
mkdirSync(directory, { recursive: true });
writeFileSync(
  join(directory, "test-fixtures.json"),
  JSON.stringify({ targetOrg, runId, createdAt: new Date().toISOString(), contacts }, null, 2) + "\n"
);
console.log(JSON.stringify({ targetOrg, runId, verifiedContactCount: check.totalSize }));
