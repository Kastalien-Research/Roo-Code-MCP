// Test-harness preload for the "config edits" cell only:
//   node --import ./cli-fs-watch.mjs apps/cli/dist/index.js ...
//
// The CLI hosts the extension on @roo-code/vscode-shim, whose createFileSystemWatcher
// never fires, so the hub cannot see `.roo/mcp.json` edits there (VS Code delivers
// them). This gives that one watcher real events. The extension bundle is unchanged.

import { unwatchFile, watchFile } from "node:fs"
import path from "node:path"

function createMcpConfigWatcher(file) {
	const listeners = { change: new Set(), create: new Set(), delete: new Set() }

	const onStat = (current, previous) => {
		const kind = current.mtimeMs === 0 ? "delete" : previous.mtimeMs === 0 ? "create" : "change"
		process.stderr.write(`[cli-fs-watch] ${kind} ${file}\n`)
		listeners[kind].forEach((listener) => listener({ fsPath: file }))
	}

	watchFile(file, { interval: 200, persistent: false }, onStat)

	const subscribe = (kind) => (listener) => {
		listeners[kind].add(listener)
		return { dispose: () => listeners[kind].delete(listener) }
	}

	return {
		onDidChange: subscribe("change"),
		onDidCreate: subscribe("create"),
		onDidDelete: subscribe("delete"),
		dispose: () => unwatchFile(file, onStat),
	}
}

// The CLI assigns its vscode mock to `global.vscode` before loading the bundle.
let mock

Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	get: () => mock,
	set(value) {
		mock = value
		const original = value.workspace.createFileSystemWatcher.bind(value.workspace)

		value.workspace.createFileSystemWatcher = (pattern, ...rest) =>
			pattern?.pattern === ".roo/mcp.json"
				? createMcpConfigWatcher(path.join(pattern.base, pattern.pattern))
				: original(pattern, ...rest)
	},
})
