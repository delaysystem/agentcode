// Simulator runtime fields the gateway injects in-process (see simEnv in
// gateway-core.ts). They are not Wrangler bindings on the gateway Worker.
interface Env {
  SIMULATION_LOCAL: string;
  CEL_ENGINE_VERSION: string;
  STATE_ENCRYPTION_KEY: string;
  HARNESS_SECRET: string;
  CONNECTED_CONFIG: string;
  LIVE_CONNECTION_SECRET: string;
  AGENTCODE_STATE_KEY: string;
}
