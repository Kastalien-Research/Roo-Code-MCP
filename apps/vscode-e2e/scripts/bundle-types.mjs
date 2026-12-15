// The compiled suites are CommonJS, so `require("@roo-code/types")` in the VS Code
// extension host would load that package's CJS build. That build `require`s the
// ESM-only ai-sdk-provider-poe, which the host cannot load.
//
// Bundle the package from source, dependencies included, into `out/node_modules`,
// where the compiled suites resolve it ahead of the workspace package.
import path from "node:path"
import { fileURLToPath } from "node:url"

import { build } from "esbuild"

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

await build({
	entryPoints: [path.resolve(appDir, "../../packages/types/src/index.ts")],
	outfile: path.join(appDir, "out/node_modules/@roo-code/types/index.js"),
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node20",
	logLevel: "warning",
})
