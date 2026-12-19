import { defineConfig } from "tsdown";

export default defineConfig([
	{
		entry: ["./src/web/index.ts", "./src/fs/index.ts"],
		platform: "node",

		dts: {
			tsc: { build: true },
		},

		fixedExtension: false,
		minify: { mangle: { keepNames: true } },
	},
]);
