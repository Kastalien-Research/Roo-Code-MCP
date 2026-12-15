// The test files are CommonJS and load `@roo-code/types` from its `dist/index.cjs`, which requires
// `ai-sdk-provider-poe/code`. That subpath is exported only under the `import` condition, so the
// require fails and the extension host never reaches the tests. Point that one request at the file
// the package exports for `import`. Must be imported before anything that loads `@roo-code/types`.
import * as fs from "fs"
import Module from "module"
import * as path from "path"

type ResolveFilename = (request: string, parent: NodeJS.Module | undefined, ...rest: unknown[]) => string

const loader = Module as unknown as { _resolveFilename: ResolveFilename }
const resolveFilename = loader._resolveFilename

loader._resolveFilename = function (this: unknown, request, parent, ...rest) {
	if (request === "ai-sdk-provider-poe/code" && parent?.filename) {
		// `parent` is `packages/types/dist/index.cjs`.
		return fs.realpathSync(
			path.resolve(path.dirname(parent.filename), "../node_modules/ai-sdk-provider-poe/dist/code.js"),
		)
	}

	return resolveFilename.call(this, request, parent, ...rest)
}
