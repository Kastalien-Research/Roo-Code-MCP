// Loaded into the CLI process with `node --import`. It does not touch the MCP
// client. The CLI's ExtensionHost publishes `global.vscode` and
// `global.__extensionHost` before it loads the extension bundle; this hooks both.
//
// 1. ROO_MCP_STATE_LOG: append every `mcpServers` message the hub posts to the
//    webview (what the MCP view would show) to a JSONL file.
// 2. ROO_MCP_WATCHER_SHIM=1: `createFileSystemWatcher` in @roo-code/vscode-shim
//    never fires, so under the CLI the hub cannot see config edits at all.
//    Replace it with a polling watcher for literal paths, which is what VS Code
//    provides to the extension natively.

import { appendFileSync, unwatchFile, watchFile } from "node:fs"
import { isAbsolute, join } from "node:path"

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

const stateLog = process.env.ROO_MCP_STATE_LOG

if (stateLog) {
	intercept("__extensionHost", (host) => {
		host?.on("extensionWebviewMessage", (message) => {
			if (message?.type !== "mcpServers") {
				return
			}

			const servers = (message.mcpServers ?? []).map((server) => ({
				name: server.name,
				status: server.status,
				disabled: server.disabled ?? false,
				error: server.error,
				instructions: server.instructions,
				tools: server.tools?.map((tool) => tool.name),
				resources: server.resources?.map((resource) => resource.uri),
				resourceTemplates: server.resourceTemplates?.map((template) => template.uriTemplate),
			}))

			appendFileSync(stateLog, JSON.stringify({ ts: Date.now(), servers }) + "\n")
		})
	})
}

function pollingWatcher(globPattern) {
	const listeners = { create: new Set(), change: new Set(), delete: new Set() }
	const file =
		typeof globPattern === "string"
			? globPattern
			: join(globPattern.baseUri?.fsPath ?? globPattern.base, globPattern.pattern)

	const onStat = (current, previous) => {
		const kind = current.mtimeMs === 0 ? "delete" : previous.mtimeMs === 0 ? "create" : "change"

		for (const listener of listeners[kind]) {
			listener({ fsPath: file, path: file, scheme: "file" })
		}
	}

	if (isAbsolute(file) && !file.includes("*")) {
		watchFile(file, { interval: 200, persistent: false }, onStat)
	}

	const subscribe = (kind) => (listener) => {
		listeners[kind].add(listener)
		return { dispose: () => listeners[kind].delete(listener) }
	}

	return {
		onDidCreate: subscribe("create"),
		onDidChange: subscribe("change"),
		onDidDelete: subscribe("delete"),
		dispose: () => unwatchFile(file, onStat),
	}
}

if (process.env.ROO_MCP_WATCHER_SHIM === "1") {
	intercept("vscode", (vscode) => {
		if (vscode?.workspace) {
			vscode.workspace.createFileSystemWatcher = pollingWatcher
		}
	})
}
