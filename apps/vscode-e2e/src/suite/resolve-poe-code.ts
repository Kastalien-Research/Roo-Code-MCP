// Harness-only workaround, imported for its side effect before anything that loads `@roo-code/types`.
//
// The CJS build of `@roo-code/types` calls `require("ai-sdk-provider-poe/code")`, but that package (2.0.18) exports
// `./code` under the `import` condition only, so the extension test host fails with ERR_PACKAGE_PATH_NOT_EXPORTED
// before any test runs. Point that one request at the package's ESM file, which the host's Node can `require`.
// The extension itself is bundled by esbuild and never takes this path.
import * as fs from "fs"
import Module from "module"
import * as path from "path"

const request = "ai-sdk-provider-poe/code"

type ResolveFilename = (request: string, parent: Module | undefined, ...rest: unknown[]) => string

const loader = Module as unknown as { _resolveFilename: ResolveFilename }
const resolveFilename = loader._resolveFilename

loader._resolveFilename = function (this: unknown, id, parent, ...rest) {
	if (id === request) {
		const file = parent?.paths
			.map((dir) => path.join(dir, "ai-sdk-provider-poe", "dist", "code.js"))
			.find((candidate) => fs.existsSync(candidate))

		if (file) {
			// The real path, so the package's own dependencies resolve from the pnpm store.
			return fs.realpathSync(file)
		}
	}

	return resolveFilename.call(this, id, parent, ...rest)
}
