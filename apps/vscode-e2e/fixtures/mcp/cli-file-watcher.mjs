// Preload for the config-edit cells of run-direct-use.mjs (`node --import`).
//
// The CLI hosts the extension on @roo-code/vscode-shim, whose `createFileSystemWatcher`
// never fires, so McpHub cannot see config edits there. This supplies a polling watcher for
// the one pattern involved, `.roo/mcp.json`, and leaves the hub's own handling (debounce,
// re-read, reconnect) as it is. Nothing else in the CLI or the extension is changed.

import { existsSync, unwatchFile, watchFile } from "node:fs"
import path from "node:path"

let vscodeApi

// ExtensionHost assigns `global.vscode` before it loads the extension bundle.
Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	enumerable: true,
	get: () => vscodeApi,
	set: (value) => {
		vscodeApi = value

		if (value?.workspace) {
			patch(value.workspace)
		}
	},
})

function patch(workspace) {
	const original = workspace.createFileSystemWatcher.bind(workspace)

	workspace.createFileSystemWatcher = (pattern, ...rest) => {
		if (pattern?.pattern !== ".roo/mcp.json") {
			return original(pattern, ...rest)
		}

		const file = path.join(pattern.base, pattern.pattern)
		const listeners = { change: new Set(), create: new Set(), delete: new Set() }
		const subscribe = (kind) => (listener) => {
			listeners[kind].add(listener)
			return { dispose: () => listeners[kind].delete(listener) }
		}
		let existed = existsSync(file)

		const poll = (current, previous) => {
			const exists = current.nlink > 0
			const kind = !exists ? "delete" : !existed ? "create" : "change"
			const changed = exists !== existed || current.mtimeMs !== previous.mtimeMs
			existed = exists

			if (changed) {
				listeners[kind].forEach((listener) => listener({ fsPath: file }))
			}
		}

		watchFile(file, { interval: 200, persistent: false }, poll)

		return {
			onDidChange: subscribe("change"),
			onDidCreate: subscribe("create"),
			onDidDelete: subscribe("delete"),
			dispose: () => unwatchFile(file, poll),
		}
	}
}
