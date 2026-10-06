import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

type Tool = {
  source: string;
  target: { uri: string };
  endpoint: string;
};

const targetOrg = process.env.SF_TARGET_ORG;
const contactEmail = process.env.TEST_CONTACT_EMAIL;
const gatewayUrl = process.env.TUBOT_NEW_GATEWAY_URL;
const retrieve64Base = process.env.RETRIEVE64_BASE_URL;
const loggingSafetyConfirmed = process.env.COOLAGENT_GATEWAY_LOGGING_SAFE === "true";

if (!targetOrg || !contactEmail || !gatewayUrl || !retrieve64Base || !loggingSafetyConfirmed) {
  throw new Error(
    "Set SF_TARGET_ORG, TEST_CONTACT_EMAIL, TUBOT_NEW_GATEWAY_URL, RETRIEVE64_BASE_URL, and COOLAGENT_GATEWAY_LOGGING_SAFE=true only after confirming the deployed gateway does not log verification codes."
  );
}
if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
  throw new Error("Run this script in an interactive terminal so the one-time code can be entered privately.");
}

const projectRoot = resolve(import.meta.dir, "../../..");
const channelId = "CoolAgent_v1";
const plannerDir = join(
  projectRoot,
  "agent_definitions/retrieved-agent-definitions/genAiPlannerBundles",
  channelId
);
const bundle = readFileSync(join(plannerDir, `${channelId}.genAiPlannerBundle`), "utf8");
const scriptBase64 = readFileSync(
  join(plannerDir, "agentScript", `${channelId}_definition.agent`),
  "utf8"
);
const agentScript = Buffer.from(scriptBase64, "base64").toString("utf8");

function runSfJson(args: string[]): any {
  const result = Bun.spawnSync(["sf", ...args, "--json"], {
    env: {
      ...process.env,
      SF_DISABLE_LOG_FILE: "true",
      SF_TEMP_SHOW_SECRETS: "true",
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
    throw new Error(`Salesforce CLI request failed (${parsed.name ?? "unknown error"}).`);
  }
  return parsed.result;
}

function quoteSoql(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

const contactQuery = runSfJson([
  "data",
  "query",
  "--target-org",
  targetOrg,
  "--query",
  `SELECT Id FROM Contact WHERE Email = '${quoteSoql(contactEmail)}' LIMIT 2`,
]);
if (contactQuery.totalSize !== 1 || contactQuery.records?.length !== 1) {
  throw new Error("The supplied email must match exactly one Contact in the target org.");
}

const org = runSfJson(["org", "display", "--target-org", targetOrg]);
const orgId = org.id;

const flowMetadata = runSfJson([
  "org",
  "list",
  "metadata",
  "--metadata-type",
  "Flow",
  "--target-org",
  targetOrg,
]);
const bundleTargets = [...bundle.matchAll(/<invocationTarget>([^<]+)<\/invocationTarget>/g)].map((match) => match[1]);
const requiredVerificationFlows = bundleTargets.filter((name) => /SendVerificationCode|VerifyCode/.test(name));
const deployedFlowNames = new Set((Array.isArray(flowMetadata) ? flowMetadata : []).map((item: any) => item.fullName));
const unavailableVerificationFlows = requiredVerificationFlows.filter((name) => !deployedFlowNames.has(name));
if (requiredVerificationFlows.length < 2 || unavailableVerificationFlows.length > 0) {
  throw new Error(
    `CoolAgent verification is unavailable in this org; missing ${unavailableVerificationFlows.length || "required"} verification Flow definition(s). No email or gateway request was sent.`
  );
}
const definitionId =
  "def_" +
  createHash("sha256")
    .update(`${orgId}:${channelId}:${bundle}`)
    .digest("hex")
    .slice(0, 16);

const definitionResponse = await fetch(`${retrieve64Base.replace(/\/$/, "")}/definitions/${definitionId}`);
if (!definitionResponse.ok) {
  throw new Error(`Retrieve64 definition lookup failed (${definitionResponse.status}).`);
}
const definition = (await definitionResponse.json()) as { orgId: string; channelId: string; tools: Tool[] };
if (definition.orgId !== orgId || definition.channelId !== channelId) {
  throw new Error("Retrieve64 definition belongs to a different Salesforce org or agent channel.");
}

const executionId = randomUUID();
const userId = `coolagent-verification-${executionId}`;
const sessionId = `coolagent-verification-${executionId}`;
const toolCallUrls = definition.tools.map(
  (tool) => `${tool.endpoint}#@actions.${tool.source.split("__").at(-1)}_${tool.source}_${tool.target.uri}`
);

async function converse(message: string): Promise<any> {
  const response = await fetch(gatewayUrl!, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      channelId,
      agentName: channelId,
      userId,
      sessionId,
      orgId,
      accessToken: org.accessToken,
      instanceUrl: org.instanceUrl,
      bypassCache: true,
      agentScript,
      currentTopic: "ServiceCustomerVerification",
      toolCallUrls,
      message,
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = (await response.json()) as any;
  const selected = body.selected_action ?? {};
  const safe = {
    httpStatus: response.status,
    action: selected.name ?? selected,
    target: selected.target,
    executed: body.tool_execution?.executed === true,
    toolSuccess: body.tool_execution?.success === true,
    toolStatus: body.tool_execution?.status,
  };
  console.log(JSON.stringify(safe));
  return { body, response };
}

// Require a separate live deployment check before sending PII or a one-time code.
const beginPrefix =
  "I own the Salesforce contact on file and need to complete the email identity check. Send a one-time code to this address: ";
const begin = await converse(`${beginPrefix}${contactEmail}`);
const sendAction = String(begin.body.selected_action?.name ?? "").toLowerCase();
if (
  begin.response.status !== 200 ||
  !sendAction.includes("sendemailverificationcode") ||
  begin.body.tool_execution?.executed !== true ||
  begin.body.tool_execution?.success !== true
) {
  throw new Error("The conversational verification-code action did not complete successfully.");
}

function readOneTimeCode(): Promise<string> {
  process.stdout.write("Enter the one-time code received in the controlled mailbox: ");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  return new Promise((resolveCode, reject) => {
    let code = "";
    const restore = () => {
      process.stdin.off("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdout.write("\n");
    };
    const onData = (chunk: Buffer) => {
      for (const byte of chunk) {
        if (byte === 3) {
          restore();
          reject(new Error("Verification cancelled."));
          return;
        }
        if (byte === 10 || byte === 13) {
          restore();
          const value = code.trim();
          if (value.length < 4 || value.length > 16) {
            reject(new Error("The entered verification code has an unexpected length."));
          } else {
            resolveCode(value);
          }
          return;
        }
        if (byte === 127 || byte === 8) code = code.slice(0, -1);
        else code += String.fromCharCode(byte);
      }
    };
    process.stdin.on("data", onData);
  });
}

const code = await readOneTimeCode();
const codePrefix =
  "I received the one-time code in my controlled email inbox and want to finish the identity check. My code is: ";
const verificationMessage = `${codePrefix}${code}`;
if (verificationMessage.indexOf(code) < 80 || verificationMessage.slice(0, 50).includes(code)) {
  throw new Error("The code would fall inside the gateway's logged message prefix; refusing to send it.");
}

const verification = await converse(verificationMessage);
const verifyAction = String(verification.body.selected_action?.name ?? "").toLowerCase();
if (
  verification.response.status !== 200 ||
  !verifyAction.includes("verifycustomer") ||
  verification.body.tool_execution?.executed !== true ||
  verification.body.tool_execution?.success !== true
) {
  throw new Error("The conversational customer-verification action did not complete successfully.");
}

console.log("CoolAgent accepted the email code through the conversation route; no verification state was edited directly.");
