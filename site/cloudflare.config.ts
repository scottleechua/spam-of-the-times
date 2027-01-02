import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "spam-of-the-times",
		compatibilityDate: "2026-12-30",
		domains: ["spamofthetimes.com"],
		workersDev: false,
		previewUrls: false,
		observability: {
			logs: {
				enabled: true,
				headSamplingRate: 1,
				invocationLogs: true,
				persist: true,
			},
		},
		assets: {
			notFoundHandling: "404-page",
		},
	},
});
