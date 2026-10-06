// Simulator dialect: upstream AgentScriptSchema plus the valid surface the simulator
// accepts (deployment metadata, legacy topics, planner attributes, prompt/external
// targets). All deltas live in this file; the vendored schema is never modified.
import {
  AGENTSCRIPT_PRIMITIVE_TYPES,
  ActionBlock,
  Block,
  BooleanValue,
  CollectionBlock,
  ExpressionValue,
  ExpressionSequence,
  InputPropertiesBlock,
  NamedBlock,
  NamedCollectionBlock,
  OutputPropertiesBlock,
  ProcedureValue,
  StringValue,
  TypedMap,
  VARIABLE_MODIFIERS,
  VariablePropertiesBlock,
} from '@agentscript/language';
import {
  AgentScriptSchema,
  StartAgentBlock,
  SubagentBlock,
  WorkflowBlock,
  ConnectedSubagentBlock,
  OrchestratorBlock,
  TriggerBlock,
  defaultSubagentFields,
} from '../agentscript-source-code/dialect/agentscript/src/schema.ts';

const SimulatorVariableProperties = VariablePropertiesBlock.extend({
  source: ExpressionValue.describe('Linked-variable source reference (e.g., @MessagingSession.Id).'),
  visibility: StringValue.describe('Authoring visibility hint (e.g., "Internal").'),
});
const SimulatorInputProperties = InputPropertiesBlock.extend({
  is_user_input: BooleanValue.describe('Whether the model supplies this input from the conversation.'),
  complex_data_type_name: StringValue.describe('Platform complex data type name (e.g., "lightning__textType").'),
});
const SimulatorOutputProperties = OutputPropertiesBlock.extend({
  is_required: BooleanValue.describe('Whether the declared output must be returned.'),
  is_displayable: BooleanValue.describe('Whether this output may be shown to the user.'),
  filter_from_agent: BooleanValue.describe('Whether this output is withheld from the agent.'),
  is_used_by_planner: BooleanValue.describe('Whether the planner may use this output.'),
  complex_data_type_name: StringValue.describe('Platform complex data type name (e.g., "lightning__textType").'),
});
const typedMapOpts = { modifiers: VARIABLE_MODIFIERS, primitiveTypes: AGENTSCRIPT_PRIMITIVE_TYPES };
const SimulatorVariables = TypedMap('VariablesBlock', SimulatorVariableProperties, typedMapOpts).describe('Global variable declarations with modifiers, types, and defaults.');
const SimulatorInputs = TypedMap('InputsBlock', SimulatorInputProperties, typedMapOpts).describe('Action input parameter declarations.');
const SimulatorOutputs = TypedMap('OutputsBlock', SimulatorOutputProperties, typedMapOpts).describe('Action output parameter declarations.').crossBlockReferenceable();
const SimulatorAction = ActionBlock.extend({
  inputs: SimulatorInputs,
  outputs: SimulatorOutputs,
  require_user_confirmation: BooleanValue.describe('Whether the user must confirm before this action runs.'),
  include_in_progress_indicator: BooleanValue.describe('Whether to show a progress indicator while this action runs.'),
  progress_indicator_message: StringValue.describe('Message shown with the progress indicator.'),
  is_used_by_planner: BooleanValue.describe('Whether the planner may select this action.'),
});
const SimulatorActions = CollectionBlock(SimulatorAction as any).describe('Collection of action definitions.');
const SimulatorModelConfig = Block('ModelConfigBlock', {
  model: StringValue.describe('Model selector URI.'),
}).describe('Model routing metadata; recorded, not executed.');
const simulatorAgentFields = { ...defaultSubagentFields, actions: SimulatorActions, model_config: SimulatorModelConfig };
const SimulatorSubagent = SubagentBlock.extend(simulatorAgentFields);
const SimulatorStartAgent = StartAgentBlock.extend(simulatorAgentFields);
const SimulatorTopic = NamedBlock('TopicBlock', { ...simulatorAgentFields }, {
  scopeAlias: 'topic',
  allowAnonymous: true,
  capabilities: ['invocationTarget', 'transitionTarget'],
} as any).describe('A topic: legacy conversation unit with the subagent shape. Lowered to a subagent.');
const SimulatorConnection = NamedBlock('ConnectionBlock', {
  description: StringValue.describe('Description of the connection route.'),
  escalation_message: StringValue.describe('Message shown to the user at handoff.'),
  outbound_route_type: StringValue.describe('Outbound route type (e.g., "OmniChannelFlow").'),
  outbound_route_name: StringValue.describe('Outbound route name (e.g., "AgentSupportFlow").'),
}, { allowAnonymous: true } as any).describe('A named escalation/route connection. Recorded, not executed.');

export const simulatorSchema = {
  ...AgentScriptSchema,
  config: AgentScriptSchema.config.extend({
    developer_name: StringValue,
    agent_label: StringValue,
    agent_template: StringValue.describe('Managed agent template reference.'),
    default_agent_user: StringValue.describe('Deployment user reference; also accepted under access:. Ignored by simulation.'),
  }),
  access: Block('AccessBlock', {
    default_agent_user: StringValue.describe('Deployment user reference for service agents.'),
  }).describe('Deployment access mapping; accepted and ignored by simulation.'),
  model_config: SimulatorModelConfig,
  knowledge: Block('KnowledgeBlock', {
    citations_enabled: BooleanValue.describe('Whether knowledge citations are enabled.'),
    citations_url: StringValue.describe('Citation link template.'),
    rag_feature_config_id: StringValue.describe('Retrieval feature configuration id.'),
  }).describe('Knowledge grounding metadata; retrieval into the prompt, not CEL-visible state.'),
  connection: NamedCollectionBlock(SimulatorConnection as any).describe('Named escalation/route connections.'),
  connections: CollectionBlock(SimulatorConnection as any).describe('Named escalation/route connections (plural mapping spelling).'),
  topic: NamedCollectionBlock(SimulatorTopic as any).describe('Legacy conversation topics with the subagent shape.'),
  actions: SimulatorActions,
  workflows: NamedCollectionBlock(WorkflowBlock.extend({
    inputs: SimulatorInputs,
    outputs: SimulatorOutputs,
    procedure: ProcedureValue.omitArrow().disallowTemplates('Use prompt for workflow instructions.'),
  })),
  connected_subagent: NamedCollectionBlock(ConnectedSubagentBlock.extend({inputs:SimulatorInputs,outputs:SimulatorOutputs})),
  orchestrator: NamedCollectionBlock(OrchestratorBlock.extend({actions:SimulatorActions,bundles:ExpressionSequence()})).singular(),
  trigger:NamedCollectionBlock(TriggerBlock.extend({schedule:StringValue,event:StringValue,inputs:ExpressionValue.describe('Dictionary binding event fields to workflow inputs.')})),
  variables: SimulatorVariables,
  start_agent: NamedCollectionBlock(SimulatorStartAgent as any).singular(),
  subagent: NamedCollectionBlock(SimulatorSubagent as any),
};
