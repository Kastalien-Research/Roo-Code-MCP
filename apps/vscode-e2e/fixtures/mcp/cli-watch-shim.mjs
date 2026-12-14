/**
 * Test harness only. Loaded into the CLI process with `node --import` for the
 * config edit cells.
 *
 * `packages/vscode-shim` implements `workspace.createFileSystemWatcher` as a
 * no-op, so in the CLI the extension never learns that `.roo/mcp.json` changed.
 * VS Code does provide those events. This replaces the no-op with a polling
 * watcher for literal (glob-free) `RelativePattern`s, so the extension's own
 * config reload code runs. Extension and CLI code are not modified.
 */
import { appendFileSync, unwatchFile, watchFile } from "node:fs"
import path from "node:path"

const log = (data) => {
	const file = process.env.ROO_FIXTURE_WATCH_LOG
	if (file) appendFileSync(file, JSON.stringify({ ts: Date.now(), ...data }) + "\n")
}

function patch(workspace) {
	const original = workspace.createFileSystemWatcher.bind(workspace)

	workspace.createFileSystemWatcher = (pattern, ...rest) => {
		if (!pattern?.base || /[*?{[]/.test(pattern.pattern)) return original(pattern, ...rest)

		const file = path.join(String(pattern.base), pattern.pattern)
		const listeners = { change: new Set(), create: new Set(), delete: new Set() }
		const on = (event) => (listener) => {
			listeners[event].add(listener)
			return { dispose: () => listeners[event].delete(listener) }
		}

		const poll = (current, previous) => {
			let event
			if (current.mtimeMs === 0) event = previous.mtimeMs === 0 ? undefined : "delete"
			else if (previous.mtimeMs === 0) event = "create"
			else if (current.mtimeMs !== previous.mtimeMs || current.size !== previous.size) event = "change"
			if (!event) return

			log({ event, file })
			for (const listener of listeners[event]) listener({ fsPath: file, path: file, scheme: "file" })
		}

		watchFile(file, { interval: 200, persistent: false }, poll)
		log({ event: "watching", file })

		return {
			onDidChange: on("change"),
			onDidCreate: on("create"),
			onDidDelete: on("delete"),
			dispose: () => unwatchFile(file, poll),
		}
	}
}

// The CLI publishes its mock as `global.vscode` before it loads the extension.
let current

Object.defineProperty(globalThis, "vscode", {
	configurable: true,
	enumerable: true,
	get: () => current,
	set: (value) => {
		current = value
		if (value?.workspace) patch(value.workspace)
	},
})
