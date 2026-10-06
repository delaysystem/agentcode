import ComplexStateManagement from "./ComplexStateManagement.template.json";
import ConditionalLogicPatterns from "./ConditionalLogicPatterns.template.json";
import ContextHandling from "./ContextHandling.template.json";
import CustomerServiceAgent from "./CustomerServiceAgent.template.json";
import EscalationPatterns from "./EscalationPatterns.template.json";
import MultiSubagentOrchestration from "./MultiSubagentOrchestration.template.json";
import SubagentDelegation from "./SubagentDelegation.template.json";
import ExampleDefinition1 from "./example-definition-1.template.json";
import ExampleDefinition2 from "./example-definition-2.template.json";
import GeneratePersonalizedSchedule from "./Generate_Personalized_Schedule.template.json";
import Example2LegacyAgent from "./example2.legacyagent.template.json";
import Example2PromptTemplate from "./example2.promptTemplate.template.json";

export interface AgentScriptDebugTemplate {
  $schema?: string;
  id: string;
  name: string;
  agentFile: string;
  description: string;
  category?: string;
  initialState: {
    currentSubagent: string;
    variables: Record<string, unknown>;
    conversation: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  };
  testExecution: {
    userInput: string;
    actionFixtures?: Record<string, unknown>;
  };
  expectedTriggers: {
    targetSubagent: string;
    subagentHistory: string[];
    actionCalls: Array<{
      name: string;
      target: string;
      inputs: Record<string, unknown>;
      expectedOutputs?: Record<string, unknown>;
    }>;
    stateMutations: Record<string, unknown>;
    llmPrompt: {
      expectedSnippets?: string[];
    };
    operations?: string[];
  };
  debugGuide?: {
    breakpoints?: Array<{ location: string; check: string }>;
    troubleshooting?: string;
  };
  cliCommand?: string;
}

export const AGENT_DEBUG_TEMPLATES: AgentScriptDebugTemplate[] = [
  ComplexStateManagement as AgentScriptDebugTemplate,
  ConditionalLogicPatterns as AgentScriptDebugTemplate,
  ContextHandling as AgentScriptDebugTemplate,
  CustomerServiceAgent as AgentScriptDebugTemplate,
  EscalationPatterns as AgentScriptDebugTemplate,
  MultiSubagentOrchestration as AgentScriptDebugTemplate,
  SubagentDelegation as AgentScriptDebugTemplate,
  ExampleDefinition1 as AgentScriptDebugTemplate,
  ExampleDefinition2 as AgentScriptDebugTemplate,
  GeneratePersonalizedSchedule as AgentScriptDebugTemplate,
  Example2LegacyAgent as AgentScriptDebugTemplate,
  Example2PromptTemplate as AgentScriptDebugTemplate,
];

export function listDebugTemplates(): AgentScriptDebugTemplate[] {
  return AGENT_DEBUG_TEMPLATES;
}

export function getDebugTemplateById(id: string): AgentScriptDebugTemplate | undefined {
  const norm = id.toLowerCase().replace(/[-_.]/g, "");
  return AGENT_DEBUG_TEMPLATES.find(
    (t) =>
      t.id.toLowerCase().replace(/[-_.]/g, "") === norm ||
      t.name.toLowerCase().replace(/[-_.]/g, "") === norm
  );
}

export function getDebugTemplateForAgentFile(filename: string): AgentScriptDebugTemplate | undefined {
  const base = filename.split("/").pop() || filename;
  return AGENT_DEBUG_TEMPLATES.find((t) => t.agentFile.endsWith(base));
}
