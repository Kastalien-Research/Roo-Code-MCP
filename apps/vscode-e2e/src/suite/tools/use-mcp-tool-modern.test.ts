import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as readline from "readline"
import * as vscode from "vscode"

import type { ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"
import { RooCodeEventName } from "../events"

const PROTOCOL_VERSION = "2026-07-28"

// Compiled to out/suite/tools, three levels below the app root.
const MODERN_SERVER = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")

type WireEntry = {
	pid: number
	kind: string
	method?: string
	headers?: Record<string, string>
	message?: RpcMessage
	body?: RpcMessage
}

type RpcMessage = {
	method?: string
	params?: {
		name?: string
		arguments?: { text?: string }
		_meta?: Record<string, unknown>
	}
}

async function readWire(file: string): Promise<WireEntry[]> {
	const text = await fs.readFile(file, "utf-8").catch(() => "")
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

const isAlive = (pid: number) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** Wait for the stdio fixtures to leave, forcing any that stay, so none writes its log again. */
async function stopStdioServers(wireLog: string) {
	const running = async () => [...new Set((await readWire(wireLog)).map(({ pid }) => pid))].filter(isAlive)

	try {
		await waitFor(async () => (await running()).length === 0, { timeout: 10_000 })
	} catch {
		for (const pid of await running()) {
			process.kill(pid, "SIGKILL")
		}

		await waitFor(async () => (await running()).length === 0, { timeout: 10_000 })
	}
}

async function stopServer(server: ChildProcess | undefined) {
	if (!server || server.exitCode !== null || server.signalCode !== null) {
		return
	}

	const exited = new Promise((resolve) => server.once("exit", resolve))
	const force = setTimeout(() => server.kill("SIGKILL"), 10_000)
	server.kill()
	await exited
	clearTimeout(force)
}

const rpcMessages = (wire: WireEntry[]) =>
	wire.flatMap((entry) => {
		const rpc = entry.message ?? entry.body
		return rpc?.method ? [{ ...rpc, pid: entry.pid }] : []
	})

suite("Roo Code use_mcp_tool Tool (2026-07-28 servers)", function () {
	setDefaultSuiteTimeout(this)

	let logDir: string
	let workspaceDir: string
	let httpServer: ChildProcess
	const wireLogs = { "modern-stdio": "", "modern-http": "" }

	suiteSetup(async () => {
		// Wire logs live outside the workspace, which holds only the MCP config.
		logDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-modern-"))
		workspaceDir = vscode.workspace.workspaceFolders![0]!.uri.fsPath
		wireLogs["modern-stdio"] = path.join(logDir, "modern-stdio.jsonl")
		wireLogs["modern-http"] = path.join(logDir, "modern-http.jsonl")

		httpServer = spawn("node", [MODERN_SERVER, "--transport", "http", "--log", wireLogs["modern-http"]], {
			stdio: ["ignore", "pipe", "inherit"],
		})

		const port = await new Promise<number>((resolve, reject) => {
			httpServer.once("error", reject)
			httpServer.once("exit", (code) => reject(new Error(`HTTP fixture exited with code ${code}`)))
			readline.createInterface({ input: httpServer.stdout! }).once("line", (line) => {
				resolve(JSON.parse(line).port)
			})
		})

		const mcpConfigPath = path.join(workspaceDir, ".roo", "mcp.json")
		await fs.mkdir(path.dirname(mcpConfigPath), { recursive: true })

		const mcpConfig = {
			mcpServers: {
				"modern-stdio": {
					command: "node",
					args: [MODERN_SERVER, "--transport", "stdio", "--log", wireLogs["modern-stdio"]],
					alwaysAllow: [],
				},
				"modern-http": {
					type: "streamable-http",
					url: `http://127.0.0.1:${port}/mcp`,
					alwaysAllow: [],
				},
			},
		}
		await fs.writeFile(mcpConfigPath, JSON.stringify(mcpConfig, null, 2))

		await sleep(2000) // Wait for Roo Code to fully initialize

		// Modify and save the file in an editor so Roo Code loads the servers.
		const mcpConfigUri = vscode.Uri.file(mcpConfigPath)
		const document = await vscode.workspace.openTextDocument(mcpConfigUri)
		const editor = await vscode.window.showTextDocument(document)
		const edit = new vscode.WorkspaceEdit()
		const fullRange = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length))

		edit.replace(
			mcpConfigUri,
			fullRange,
			document.getText().replace(/"alwaysAllow": \[\]/g, '"alwaysAllow": ["echo", "slow"]'),
		)
		await vscode.workspace.applyEdit(edit)
		await editor.document.save()
		await vscode.commands.executeCommand("workbench.action.closeActiveEditor")

		await sleep(5000) // Wait for MCP servers to initialize
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		// Deleting the config file makes the extension close its servers.
		await fs.rm(path.join(workspaceDir, ".roo", "mcp.json"), { force: true })
		await stopStdioServers(wireLogs["modern-stdio"])
		await stopServer(httpServer)

		const removal = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }
		await fs.rm(path.join(workspaceDir, ".roo"), removal)
		await fs.rm(logDir, removal)
	})

	setup(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await sleep(100)
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await sleep(100)
	})

	/** Ask the agent to call `echo` on one server and check what came back. */
	async function callEcho(serverName: keyof typeof wireLogs) {
		const api = globalThis.api
		const nonce = `nonce-${Date.now()}`
		const responses: string[] = []
		let requestedTool: string | null = null
		let attemptCompletionCalled = false
		let errorOccurred: string | null = null

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type === "ask" && message.ask === "use_mcp_server" && message.text && !message.partial) {
				requestedTool = JSON.parse(message.text).toolName
			}

			if (message.type === "say" && message.say === "mcp_server_response" && message.text) {
				responses.push(message.text)
			}

			if (message.type === "say" && message.say === "completion_result") {
				attemptCompletionCalled = true
			}

			if (message.type === "say" && message.say === "error") {
				errorOccurred = message.text || "Unknown error"
				console.error("Error:", message.text)
			}
		}
		api.on(RooCodeEventName.Message, messageHandler)

		try {
			await api.startNewTask({
				configuration: {
					mode: "code",
					autoApprovalEnabled: true,
					alwaysAllowMcp: true,
					mcpEnabled: true,
				},
				text: `Use the MCP server "${serverName}" and call its echo tool with the argument text set to "${nonce}". Then complete the task, quoting the result. Do not use any other tool; if the server is unavailable, say so.`,
			})

			await waitFor(() => attemptCompletionCalled, { timeout: 90_000 })

			assert.strictEqual(requestedTool, "echo", "Should have used the echo tool")
			assert.ok(
				responses.some((response) => response.includes(`echo: ${nonce}`)),
				`MCP server response should contain the nonce. Got: ${responses.join(" | ").substring(0, 200)}`,
			)
			assert.strictEqual(errorOccurred, null, "No errors should have occurred")
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}

		const wire = await readWire(wireLogs[serverName])
		const messages = rpcMessages(wire)
		const call = messages.find((m) => m.method === "tools/call" && m.params?.arguments?.text === nonce)

		assert.ok(call, "Wire log should show the tools/call")
		assert.strictEqual(call.params?._meta?.["io.modelcontextprotocol/protocolVersion"], PROTOCOL_VERSION)
		assert.ok(call.params?._meta?.["io.modelcontextprotocol/clientCapabilities"], "clientCapabilities in _meta")
		const clientInfo = call.params?._meta?.["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined
		assert.strictEqual(clientInfo?.name, "Roo Code")
		assert.ok(!messages.some((m) => m.method === "initialize"), "No initialize handshake")

		return { wire, messages, call }
	}

	test("Should call a 2026-07-28 stdio server without the initialize handshake", async function () {
		const { messages, call } = await callEcho("modern-stdio")

		assert.ok(
			messages.some((m) => m.method === "server/discover" && m.pid !== call.pid),
			"A sibling process should have received server/discover",
		)
	})

	test("Should call a 2026-07-28 Streamable HTTP server with stateless POSTs", async function () {
		const { wire } = await callEcho("modern-http")
		const exchanges = wire.filter((entry) => entry.kind === "http")

		for (const { method, headers, body } of exchanges) {
			assert.strictEqual(method, "POST", "Only POST requests")
			assert.strictEqual(headers?.["mcp-protocol-version"], PROTOCOL_VERSION)
			assert.strictEqual(headers?.["mcp-method"], body?.method)
			assert.strictEqual(headers?.["mcp-session-id"], undefined, "No session id")

			if (body?.method === "tools/call") {
				assert.strictEqual(headers?.["mcp-name"], "echo")
			}
		}
	})
})
