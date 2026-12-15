// Preloaded into the CLI process by run-direct-use.mjs (`node --require`). The
// CLI and the extension bundle run unmodified; this file does two things:
//
// 1. Observes (every cell): records each `mcpServers` message the hub posts to
//    the webview, i.e. what the MCP view would show, to MCP_HARNESS_STATE_LOG.
//
// 2. Substitutes (config-edits cells only, MCP_HARNESS_WATCH=1): the CLI's
//    vscode-shim returns a FileSystemWatcher that never fires
//    (packages/vscode-shim/src/api/WorkspaceAPI.ts, createFileSystemWatcher), so
//    headless the hub never notices an edit to .roo/mcp.json. For that one path
//    this supplies a polling watcher in place of the one VS Code would provide.
//    The hub code that reacts to the events is the real bundled code.
const fs = require("node:fs")
const path = require("node:path")

function intercept(name, onSet) {
	let value
	Object.defineProperty(globalThis, name, {
		configurable: true,
		enumerable: true,
		get: () => value,
		set: (next) => {
			value = next
			onSet(next)
		},
	})
}

const stateLog = process.env.MCP_HARNESS_STATE_LOG

intercept("__extensionHost", (host) => {
	if (!stateLog) return
	host.on("extensionWebviewMessage", (message) => {
		if (message?.type !== "mcpServers") return
		fs.appendFileSync(stateLog, JSON.stringify({ ts: Date.now(), servers: message.mcpServers }) + "\n")
	})
})

function pollingWatcher(file) {
	const listeners = { change: new Set(), create: new Set(), delete: new Set() }
	const subscribe = (kind) => (listener) => {
		listeners[kind].add(listener)
		return { dispose: () => listeners[kind].delete(listener) }
	}
	const onStat = (now, before) => {
		let kind
		if (now.nlink === 0) kind = before.nlink === 0 ? undefined : "delete"
		else if (before.nlink === 0) kind = "create"
		else if (now.mtimeMs !== before.mtimeMs || now.size !== before.size) kind = "change"
		if (kind) for (const listener of listeners[kind]) listener({ fsPath: file, path: file })
	}
	fs.watchFile(file, { interval: 200 }, onStat)
	return {
		onDidChange: subscribe("change"),
		onDidCreate: subscribe("create"),
		onDidDelete: subscribe("delete"),
		dispose: () => fs.unwatchFile(file, onStat),
	}
}

if (process.env.MCP_HARNESS_WATCH === "1") {
	intercept("vscode", (vscode) => {
		const original = vscode.workspace.createFileSystemWatcher.bind(vscode.workspace)
		vscode.workspace.createFileSystemWatcher = (pattern, ...rest) =>
			pattern?.pattern === ".roo/mcp.json"
				? pollingWatcher(path.join(String(pattern.base), pattern.pattern))
				: original(pattern, ...rest)
	})
}
