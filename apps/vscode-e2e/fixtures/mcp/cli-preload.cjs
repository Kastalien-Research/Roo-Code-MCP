// Preloaded into the CLI by run-direct-use.mjs (`node -r`). Test harness only.
//
// 1. MCP_HUB_STATE_LOG: records every `mcpServers` message the extension sends to its UI, which is
//    the client's own view of each server (status, instructions, tools, resources, templates).
// 2. MCP_SHIM_WATCH=1: the CLI's VS Code shim has a createFileSystemWatcher that never fires, so
//    the hub cannot react to config edits there. This gives the two MCP config files a real watcher,
//    which is what VS Code itself provides. Only the config-edit cells set it.

const fs = require("node:fs")
const path = require("node:path")

function onAssign(name, apply) {
	let current
	Object.defineProperty(globalThis, name, {
		configurable: true,
		enumerable: true,
		get: () => current,
		set: (value) => {
			current = value
			apply(value)
		},
	})
}

const stateLog = process.env.MCP_HUB_STATE_LOG

if (stateLog) {
	onAssign("__extensionHost", (host) => {
		host?.on("extensionWebviewMessage", (message) => {
			if (message?.type === "mcpServers") {
				fs.appendFileSync(stateLog, JSON.stringify({ ts: Date.now(), servers: message.mcpServers }) + "\n")
			}
		})
	})
}

if (process.env.MCP_SHIM_WATCH === "1") {
	onAssign("vscode", (vscode) => {
		const workspace = vscode?.workspace

		if (!workspace) {
			return
		}

		const original = workspace.createFileSystemWatcher.bind(workspace)

		workspace.createFileSystemWatcher = (glob, ...rest) => {
			const file = glob?.base && glob?.pattern ? path.join(glob.base, glob.pattern) : undefined

			if (!file || !["mcp.json", "mcp_settings.json"].includes(path.basename(file))) {
				return original(glob, ...rest)
			}

			const listeners = { change: [], create: [], delete: [] }
			const on = (kind) => (listener) => {
				listeners[kind].push(listener)
				return { dispose: () => listeners[kind].splice(listeners[kind].indexOf(listener), 1) }
			}
			const poll = (current, previous) => {
				const kind = current.nlink === 0 ? "delete" : previous.nlink === 0 ? "create" : "change"

				if (current.nlink === 0 && previous.nlink === 0) {
					return
				}

				for (const listener of listeners[kind]) {
					listener({ fsPath: file })
				}
			}

			fs.watchFile(file, { interval: 200 }, poll)

			return {
				onDidChange: on("change"),
				onDidCreate: on("create"),
				onDidDelete: on("delete"),
				dispose: () => fs.unwatchFile(file, poll),
			}
		}
	})
}
