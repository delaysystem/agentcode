// Runtime-injected internal keys (never wrangler bindings): the web worker
// shims these onto env when delegating to the simulator fetch in-process.
// Always set (possibly to the documented empty defaults), mirroring the
// values the Bun harness injects for the simulator worker.
interface Env {
  HARNESS_SECRET: string;
  CEL_ENGINE_VERSION: string;
  STATE_ENCRYPTION_KEY: string;
  CONNECTED_CONFIG: string;
  LIVE_CONNECTION_SECRET: string;
  CLOUDFLARE_AI_GATEWAY_ID?: string;
}
