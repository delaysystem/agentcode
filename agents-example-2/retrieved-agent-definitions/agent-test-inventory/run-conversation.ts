import { appendFileSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const [agentName, topic, testId, ...messageParts] = process.argv.slice(2);
const message = messageParts.join(" ");
const targetOrg = process.env.SF_TARGET_ORG;
const gatewayUrl = process.env.TUBOT_NEW_GATEWAY_URL;
const retrieve64Base = process.env.RETRIEVE64_BASE_URL;
if (!agentName || !testId || !message || !targetOrg || !gatewayUrl || !retrieve64Base) {
  throw new Error(
    "Usage: SF_TARGET_ORG=... TUBOT_NEW_GATEWAY_URL=... RETRIEVE64_BASE_URL=... bun run run-conversation.ts <agent> <topic|-> <test-id> <natural-language message>"
  );
}

const inventoryDir = import.meta.dir;
const inventory = JSON.parse(readFileSync(join(inventoryDir, "retrieve64-tools.json"), "utf8"));
const agent = inventory.find((item: any) => item.channelId === agentName || item.agent === agentName);
if (!agent) throw new Error(`No retrieved tool inventory for '${agentName}'.`);

function runSf(args: string[], includeAccessToken = false): any {
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    SF_DISABLE_LOG_FILE: "true",
    SF_USE_GENERIC_UNIX_KEYCHAIN: "true",
  };
  if (includeAccessToken) childEnv.SF_TEMP_SHOW_SECRETS = "true";
  else delete childEnv.SF_TEMP_SHOW_SECRETS;
  const result = Bun.spawnSync(["sf", ...args, "--json"], {
    env: childEnv,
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
    throw new Error(`Salesforce CLI request failed (${parsed.name ?? "unknown error"}).`);
  }
  return parsed.result;
}

const org = runSf(["org", "display", "--target-org", targetOrg], true);
let prompt = message;
const fixturePath = join(inventoryDir, "test-fixtures.json");
let fixtures: any;
try {
  fixtures = JSON.parse(readFileSync(fixturePath, "utf8"));
} catch {}
if (fixtures && fixtures.targetOrg !== targetOrg) {
  throw new Error("Test fixtures belong to a different Salesforce CLI alias.");
}
if (prompt.includes("{{RUN_ID}}")) {
  if (!fixtures?.runId) throw new Error("{{RUN_ID}} requires prepared Salesforce test fixtures.");
  prompt = prompt.replaceAll("{{RUN_ID}}", fixtures.runId);
}
if (prompt.includes("{{CONTACT_A_ID}}") || prompt.includes("{{CONTACT_A_EMAIL}}") || prompt.includes("{{CONTACT_A_LASTNAME}}")) {
  const contact = fixtures?.contacts?.[0];
  if (!contact) throw new Error("Contact A fixture is unavailable.");
  prompt = prompt
    .replaceAll("{{CONTACT_A_ID}}", contact.id)
    .replaceAll("{{CONTACT_A_EMAIL}}", contact.email)
    .replaceAll("{{CONTACT_A_LASTNAME}}", contact.lastName);
}
if (prompt.includes("{{CONTACT_B_ID}}")) {
  if (!fixtures?.contacts?.[1]) throw new Error("Contact B fixture is unavailable.");
  prompt = prompt.replaceAll("{{CONTACT_B_ID}}", fixtures.contacts[1].id);
}
if (prompt.includes("{{VIP_ID}}")) {
  const query = runSf([
    "data",
    "query",
    "--target-org",
    targetOrg,
    "--query",
    "SELECT Id FROM MarketSegment WHERE Name = 'VIP Customers' LIMIT 1",
  ]);
  const vipId = query.records?.[0]?.Id;
  if (!vipId) throw new Error("Salesforce CLI could not resolve the requested segment.");
  prompt = prompt.replaceAll("{{VIP_ID}}", vipId);
}
if (prompt.includes("{{TEST_SEGMENT_ID}}") || prompt.includes("{{TEST_SEGMENT_NAME}}")) {
  if (!fixtures?.runId) throw new Error("Test segment macros require prepared Salesforce test fixtures.");
  const testSegmentName = `AgentQA_${fixtures.runId}`;
  const query = runSf([
    "data",
    "query",
    "--target-org",
    targetOrg,
    "--query",
    `SELECT Id, Name FROM MarketSegment WHERE Name = '${testSegmentName}' LIMIT 1`,
  ]);
  const testSegment = query.records?.[0];
  if (!testSegment?.Id) throw new Error("Salesforce CLI could not resolve the test segment created by conversation.");
  prompt = prompt
    .replaceAll("{{TEST_SEGMENT_ID}}", testSegment.Id)
    .replaceAll("{{TEST_SEGMENT_NAME}}", testSegment.Name);
}

const plannerDir = join(
  inventoryDir,
  "..",
  "genAiPlannerBundles",
  agent.planner
);
const bundle = readFileSync(join(plannerDir, `${agent.planner}.genAiPlannerBundle`), "utf8");
const callId = randomUUID();
const payload: Record<string, any> = {
  channelId: agent.channelId,
  agentName: agent.channelId,
  userId: `agent-test-${callId}`,
  sessionId: `agent-test-${callId}`,
  orgId: org.id,
  accessToken: org.accessToken,
  instanceUrl: org.instanceUrl,
  bypassCache: true,
  toolCallUrls: agent.tools.map(
    (tool: any) =>
      `${tool.endpoint}#@actions.${tool.name}_${tool.source}_${tool.target.uri}`
  ),
  message: prompt,
};
if (topic && topic !== "-") payload.currentTopic = topic;

if (agent.channelId === "Coral_Cloud_Employee_Agent") {
  payload.agentXml = bundle;
} else {
  const encoded = readFileSync(join(plannerDir, "agentScript", `${agent.planner}_definition.agent`), "utf8");
  payload.agentScript = Buffer.from(encoded, "base64").toString("utf8");
}

const response = await fetch(gatewayUrl, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(180_000),
});
const body = (await response.json()) as any;
const selected = body.selected_action ?? {};
const execution = body.tool_execution ?? {};
let endpointPath: string | undefined;
try {
  endpointPath = new URL(execution.url).pathname;
} catch {}
const data = execution.data ?? {};
const safeFields = [
  "status",
  "totalSize",
  "recordId",
  "objectApiName",
  "creditId",
  "segmentId",
  "marketSegmentId",
  "segmentName",
  "marketSegmentType",
  "publishType",
  "creationStatus",
  "segmentSizeClassification",
  "estimatedRecordsProcessed",
  "estimatedCredits",
  "publishStatus",
  "lastPublishedStatus",
];
const resultFields = Object.fromEntries(
  safeFields.filter((key) => data[key] !== undefined).map((key) => [key, data[key]])
);
if (data.fields && typeof data.fields === "object") {
  const safeFixtureFields = Object.fromEntries(
    ["Id", "FirstName", "LastName"]
      .filter((key) => data.fields[key] !== undefined)
      .map((key) => [key, data.fields[key]])
  );
  if (Object.keys(safeFixtureFields).length > 0) resultFields.fixtureFields = safeFixtureFields;
  resultFields.returnedFieldNames = Object.keys(data.fields);
}
if (typeof data.groundingText === "string") {
  resultFields.fallbackStatusTextDetected = data.groundingText.includes("Status: Active");
}
if (typeof data.summary === "string") {
  resultFields.staticSummaryFallbackDetected = data.summary.includes("active reservation and verified membership status");
  const fixtureLastName = fixtures?.contacts?.[0]?.lastName;
  resultFields.summaryContainsFixtureLastName = typeof fixtureLastName === "string" && data.summary.includes(fixtureLastName);
}
const summary = {
  testId,
  agent: agent.agent,
  conversation: true,
  httpStatus: response.status,
  gatewaySuccess: body.success,
  selectedSubagent: body.selected_subagent,
  selectedAction: selected.name ?? selected,
  selectedTarget: selected.target,
  inputKeys: Object.keys(selected.inputs ?? {}),
  retrieve64Path: endpointPath,
  toolExecuted: execution.executed === true,
  toolSuccess: execution.success === true,
  toolStatus: execution.status,
  toolDurationMs: execution.duration_ms,
  toolResult: resultFields,
};
appendFileSync(join(inventoryDir, "conversation-results.jsonl"), JSON.stringify(summary) + "\n");
console.log(JSON.stringify(summary, null, 2));
