import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Fail-closed stubs for external RPC services. Unit tests never call the
// real Laya or Trust Layer workers; these exist only so Miniflare can
// resolve the service bindings declared in wrangler.jsonc. Any call throws
// instead of returning fabricated results.
const layaStub = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class LayaRpc extends WorkerEntrypoint {
	async handoff() {
		throw new Error("LAYA_STUB_UNAVAILABLE");
	}
}
`;
const trustStub = `
import { WorkerEntrypoint } from "cloudflare:workers";
export class TrustLayerWorkerEntrypoint extends WorkerEntrypoint {
	async detect() {
		throw new Error("TRUST_STUB_UNAVAILABLE");
	}
	async moderate() {
		throw new Error("TRUST_STUB_UNAVAILABLE");
	}
}
`;

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: { configPath: "./wrangler.jsonc" },
			miniflare: {
				workers: [
					{ name: "tubot-laya", modules: true, script: layaStub },
					{ name: "tubot-trust-layer", modules: true, script: trustStub },
				],
			},
		}),
	],
});
