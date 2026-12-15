// Preloaded (`node --require`) into the CLI for the config-edit cells only.
//
// The CLI's vscode-shim returns a file watcher that never fires, so the hub
// cannot see edits to `.roo/mcp.json` there, before or after the upgrade. This
// gives the MCP config watchers real events, as VS Code would. The client code
// under test is not touched.
const fs = require("fs")
const path = require("path")

function watchFile(vscode, file) {
	const listeners = { change: new Set(), create: new Set(), delete: new Set() }

	const subscribe = (type) => (listener) => {
		listeners[type].add(listener)
		return { dispose: () => listeners[type].delete(listener) }
	}

	const onStat = (current, previous) => {
		let type = "change"

		if (current.mtimeMs === 0) {
			type = "delete"
		} else if (previous.mtimeMs === 0) {
			type = "create"
		}

		for (const listener of listeners[type]) {
			listener(vscode.Uri.file(file))
		}
	}

	fs.watchFile(file, { interval: 200, persistent: false }, onStat)

	return {
		onDidChange: subscribe("change"),
		onDidCreate: subscribe("create"),
		onDidDelete: subscribe("delete"),
		dispose: () => fs.unwatchFile(file, onStat),
	}
}

function patch(vscode) {
	const original = vscode.workspace.createFileSystemWatcher.bind(vscode.workspace)

	vscode.workspace.createFileSystemWatcher = (glob, ...rest) => {
		const file = glob && typeof glob === "object" ? path.join(glob.base, glob.pattern) : undefined

		return file && /(mcp|mcp_settings)\.json$/.test(file) ? watchFile(vscode, file) : original(glob, ...rest)
	}

	process.stderr.write("[cli-watch-preload] MCP config file watching enabled\n")
}

// The CLI assigns `global.vscode` before it loads the extension bundle.
let current

Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	enumerable: true,
	get: () => current,
	set: (value) => {
		current = value

		if (value?.workspace) {
			patch(value)
		}
	},
})
