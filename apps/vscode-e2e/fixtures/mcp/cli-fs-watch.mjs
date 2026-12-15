// Preloaded (`node --import`) into the CLI for the config-edits cell only.
//
// The CLI runs the extension against @roo-code/vscode-shim, whose
// createFileSystemWatcher returns a watcher that never fires, so the hub cannot
// see edits to .roo/mcp.json there. This stands in for VS Code's watcher for that
// one file. The hub, its handlers and its debounce are the real ones.
import { watchFile, unwatchFile } from "node:fs"
import path from "node:path"

const CONFIG = ".roo/mcp.json"

function watchConfig(file) {
	const listeners = { change: new Set(), create: new Set(), delete: new Set() }
	const emit = (kind) => listeners[kind].forEach((listener) => listener({ fsPath: file }))
	const on = (kind) => (listener) => {
		listeners[kind].add(listener)
		return { dispose: () => listeners[kind].delete(listener) }
	}
	const poll = (current, previous) => {
		if (current.nlink === 0) {
			emit("delete")
		} else if (previous.nlink === 0) {
			emit("create")
		} else if (current.mtimeMs !== previous.mtimeMs) {
			emit("change")
		}
	}

	watchFile(file, { interval: 200 }, poll)
	process.stderr.write(`[cli-fs-watch] watching ${file}\n`)

	return {
		onDidChange: on("change"),
		onDidCreate: on("create"),
		onDidDelete: on("delete"),
		dispose: () => unwatchFile(file, poll),
	}
}

// The CLI assigns `global.vscode` before it loads the extension bundle.
let api

Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	get: () => api,
	set(value) {
		api = value
		const workspace = value?.workspace

		if (workspace) {
			const original = workspace.createFileSystemWatcher.bind(workspace)

			workspace.createFileSystemWatcher = (pattern, ...rest) =>
				pattern?.pattern === CONFIG
					? watchConfig(path.join(pattern.base, pattern.pattern))
					: original(pattern, ...rest)
		}
	},
})
