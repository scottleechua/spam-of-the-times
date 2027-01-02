import { defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "spam-of-the-times",
		compatibilityDate: "2026-12-30",
		assets: {
			notFoundHandling: "404-page",
		},
	},
});
