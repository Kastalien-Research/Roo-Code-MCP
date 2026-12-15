/**
 * Loaded into the CLI process with `node --import`, for the config-edit cells only.
 *
 * The CLI's vscode-shim has a `createFileSystemWatcher` that never fires, so McpHub
 * cannot see edits to .roo/mcp.json there. McpHub also reloads that file when the
 * workspace folders change, through the same `updateServerConnections` diff, so
 * this fires that event whenever the file named in ROO_MCP_RELOAD_FILE changes.
 */

import { watchFile } from "node:fs"

const file = process.env.ROO_MCP_RELOAD_FILE

if (file) {
	watchFile(file, { interval: 200, persistent: false }, () => {
		const emitter = globalThis.vscode?.workspace?._onDidChangeWorkspaceFolders

		if (emitter) {
			emitter.fire({ added: [], removed: [] })
			process.stderr.write("[reload-preload] config changed, fired onDidChangeWorkspaceFolders\n")
		} else {
			process.stderr.write("[reload-preload] config changed, but no workspace emitter was found\n")
		}
	})
}
