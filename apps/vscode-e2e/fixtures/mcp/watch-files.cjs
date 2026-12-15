// Preloaded into the CLI for the config-edits cell only (`node --require`).
//
// apps/cli runs the extension against packages/vscode-shim, whose
// `createFileSystemWatcher` never fires, so McpHub cannot see edits to mcp.json
// there. This gives that one host function real behaviour for literal file paths
// (which is what McpHub watches), the way VS Code does. McpHub itself is untouched.

const fs = require("node:fs")
const path = require("node:path")

function install(vscode) {
	const original = vscode.workspace.createFileSystemWatcher.bind(vscode.workspace)

	vscode.workspace.createFileSystemWatcher = (globPattern, ...rest) => {
		const { base, pattern } = globPattern ?? {}

		if (typeof base !== "string" || typeof pattern !== "string" || /[*?{}[\]]/.test(pattern)) {
			return original(globPattern, ...rest)
		}

		const target = path.join(base, pattern)
		const listeners = { change: new Set(), create: new Set(), delete: new Set() }

		const onStat = (current, previous) => {
			const kind = current.mtimeMs === 0 ? "delete" : previous.mtimeMs === 0 ? "create" : "change"

			if (kind === "change" && current.mtimeMs === previous.mtimeMs && current.size === previous.size) return

			for (const listener of listeners[kind]) listener({ fsPath: target })
		}

		fs.watchFile(target, { interval: 200, persistent: false }, onStat)

		const subscribe = (kind) => (listener) => {
			listeners[kind].add(listener)
			return { dispose: () => listeners[kind].delete(listener) }
		}

		return {
			onDidChange: subscribe("change"),
			onDidCreate: subscribe("create"),
			onDidDelete: subscribe("delete"),
			dispose: () => fs.unwatchFile(target, onStat),
		}
	}

	process.stderr.write("watch-files: file watching enabled for literal paths\n")
}

// The CLI assigns `global.vscode` before it loads the extension bundle.
let api

Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	enumerable: true,
	get: () => api,
	set: (value) => {
		api = value

		if (value?.workspace) install(value)
	},
})
