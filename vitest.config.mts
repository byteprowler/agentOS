import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
	plugins: [
		cloudflareTest({
			wrangler: {
				configPath: "./wrangler.test.jsonc",
			},
		}),
	],

	test: {
		include: [
			"test/**/*.spec.ts",
		],

		testTimeout: 30000,

		hookTimeout: 30000,

		deps: {
			optimizer: {
				ssr: {
					enabled: true,

					include: [
						"@earendil-works/pi-ai > partial-json",
					],
				},
			},
		},
	},
});
