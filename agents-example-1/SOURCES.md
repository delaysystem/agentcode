# Salesforce Agent Corpus — Real Examples

Real agent definitions collected from public GitHub repositories on 2026-10-04, for use as ingestion and parity test material for the TuBot runtime. Every file is an unmodified copy from its source repository; consult each source repo for its license terms (Salesforce sample repos are typically Apache-2.0 or BSD; some community repos carry no explicit license, in which case treat the files as reference-only).

## 01-agent-script — Agent Script (.agent) files, 37 agents

- **agent-script-recipes** (Salesforce official, github.com/trailheadapps/agent-script-recipes) — 31 agents: 25 pattern recipes (language essentials, action configuration, reasoning mechanics, architectural patterns), 5 future recipes (state management, conditional logic, context handling, subagent delegation and orchestration), and one complete service agent, CustomerServiceAgent.
- **afdx-testdrive** (Salesforce official, github.com/forcedotcom/afdx-pro-code-testdrive) — Local_Info_Agent, a complete working agent from the Agentforce DX test drive.
- **sfdx-templates** (Salesforce official, github.com/forcedotcom/salesforcedx-templates) — the Local_Info_Agent template shipped with the Salesforce DX project templates. A different revision from the test-drive copy; both are kept.
- **sf-demo** (community, github.com/dfelcey/sf-demo) — Pronto_Service_Agent, a complete service agent in a packaging demo project.
- **migration-toolkit** (community, github.com/skyrmionz/agentforce-migration-toolkit) — Basic_Agent and Hybrid_Reasoning_Agent, written as migration targets from Einstein Bots.

Each agent folder contains the `.agent` source and its `.bundle-meta.xml`.

## 02-einstein-bot-xml-legacy — legacy Einstein Bot XML (BotDefinition)

Bots in the pre-Agentforce XML format: a `.bot-meta.xml` header plus a `.botVersion-meta.xml` carrying `<botDialogs>` with dialog steps, and no GenAi planner bundle.

- **finaidbot** (Salesforce.org Impact Labs, github.com/salesforce-org-impact-labs/finaidbot) — Alpha1, a complete production FAFSA help bot: 21 dialogs, 67 steps, ~45 KB of BotVersion XML.
- **sf-decomposer-fixtures** (community tooling fixtures, github.com/mcarvin8/sf-decomposer) — Sample_Chat_Bot (8 dialogs), Assessment_Bot (16 dialogs, 82 steps), Internal_Copilot_Sample.

## 03-agentforce-genai-xml — Agentforce agents in the GenAi XML stack

Complete agent systems in the Bot + GenAiPlannerBundle + GenAiPlugin + GenAiFunction metadata format that `sf agent publish` generates from Agent Script: the bot header and version XML plus, per system, the planner bundles, topic plugins, and function definitions with their input/output schemas.

- **coral-cloud-service** and **coral-cloud-employee** (Salesforce official sample app, github.com/trailheadapps/coral-cloud) — the Coral_Cloud_Agent service agent and Coral_Cloud_Employee_Agent.
- **sf-demo** (github.com/dfelcey/sf-demo) — Merchant_Support_Agent and Agentforce_Employee_Agent with their planner bundles.
- **migration-toolkit** (github.com/skyrmionz/agentforce-migration-toolkit) — Basic_Agent and Hybrid_Reasoning_Agent bot XML with plugins and functions.
- **skills-gap** (github.com/smartmarquezz/salesforce_skills_gap_analyzer) — Salesforce_Skills_Gap_Analyzer, a complete single-topic service agent with planner bundle and a flow-backed function.
- **mortagate** (github.com/allura-ecosystem/mortagate) — four Veridact mortgage-auditor agent variants (CLI, Copilot v4, Employee, Internal) with their planner bundles, plugins, and functions; the largest multi-agent system in this category.
- **hytech** (github.com/hytechpro-keshav/agentforce) — Revenue_Operations_Intelligence_Agent and two Services_Org_Intelligence showcase agents, from the project's force-app and its unpackaged metadata retrieve.
- **learning** (github.com/armahajan24/salesforce-agentforce-data-cloud-learning-project) — Product_Support_Agent, the agent shell from a ten-use-case Agentforce learning project.
- **agentic-iot** (github.com/cloudarchitect101/cloud-agentic-iot) — the Patient_Care planner bundle, topic plugin, and escalation function; the bot header itself is not committed in that repo.
- **carousel** (github.com/rjsmith87/agentforce-product-carousel) — planner bundles and a large function library (with input/output schemas) for an Apex-driven product carousel agent; the bot definitions it serves are SDO demo-org bots not committed in the repo.

Note: action targets referenced by these systems (Apex classes, flows, prompt templates) live in the source repositories and are not copied here; this corpus holds the agent-defining metadata.
