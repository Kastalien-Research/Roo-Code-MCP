import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

const PROTOCOL = "2026-07-28"
const RESOURCE_URI = "fixture://status"
const RESOURCE_TEXT = "The fixture status is OK (marker 7f3a9c). This sentence is the whole content of the resource."
const FIXTURE = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")

type WireEntry = {
	pid: number
	event: string
	method?: string
	headers?: Record<string, string>
	message?: { id?: number | string; method?: string; params?: { _meta?: Record<string, unknown> } }
}

suite("Roo Code use_mcp_tool Tool with a 2026-07-28 server", function () {
	setDefaultSuiteTimeout(this)

	let tempDir: string
	let mcpConfig: string
	let httpServer: ChildProcess | undefined

	suiteSetup(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-modern-"))
		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || tempDir
		mcpConfig = path.join(workspaceDir, ".roo", "mcp.json")
		await fs.mkdir(path.dirname(mcpConfig), { recursive: true })
	})

	suiteTeardown(async () => {
		httpServer?.kill()
		await fs.rm(path.dirname(mcpConfig), { recursive: true, force: true })
		await fs.rm(tempDir, { recursive: true, force: true })
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		httpServer?.kill()
		httpServer = undefined

		// Remove the server before the next test configures its own.
		await fs.writeFile(mcpConfig, JSON.stringify({ mcpServers: {} }))
		await sleep(2000)
	})

	async function readWire(wireLog: string): Promise<WireEntry[]> {
		const content = await fs.readFile(wireLog, "utf-8").catch(() => "")
		return content
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
	}

	function startHttpServer(wireLog: string): Promise<string> {
		return new Promise((resolve, reject) => {
			const child = spawn("node", [FIXTURE, "http", "--log", wireLog], {
				env: { PATH: process.env.PATH },
				stdio: ["ignore", "pipe", "inherit"],
			})
			httpServer = child

			let output = ""
			child.once("error", reject)
			child.once("exit", (code) => reject(new Error(`Fixture server exited with code ${code}`)))
			child.stdout!.on("data", (data) => {
				output += data
				const match = output.match(/LISTENING (\d+)/)

				if (match) {
					resolve(`http://127.0.0.1:${match[1]}/mcp`)
				}
			})
		})
	}

	/** Configure the server, ask the agent to use it, and check the transcript. */
	async function useServer(server: Record<string, unknown>, wireLog: string) {
		const api = globalThis.api
		const nonce = `nonce-${Date.now()}`
		const responses: string[] = []
		let completed = false
		let errorOccurred: string | null = null

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type !== "say" || message.partial) {
				return
			}

			if (message.say === "mcp_server_response") {
				responses.push(message.text || "")
				console.log("MCP server response received:", message.text?.substring(0, 200))
			} else if (message.say === "completion_result") {
				completed = true
			} else if (message.say === "error") {
				errorOccurred = message.text || "Unknown error"
				console.error("Error:", message.text)
			}
		}
		api.on(RooCodeEventName.Message, messageHandler)

		try {
			await fs.writeFile(
				mcpConfig,
				JSON.stringify({ mcpServers: { fixture: { ...server, alwaysAllow: ["echo", "slow"] } } }, null, 2),
			)

			// The server is connected once it has been asked for its resource templates.
			await waitFor(
				async () => (await readWire(wireLog)).some((e) => e.message?.method === "resources/templates/list"),
				{ timeout: 30_000 },
			)
			await sleep(1000)

			await api.startNewTask({
				configuration: {
					mode: "code",
					autoApprovalEnabled: true,
					alwaysAllowMcp: true,
					mcpEnabled: true,
				},
				text: `Use the MCP server "fixture". First call its echo tool with the argument "text" set to exactly "${nonce}". Then use access_mcp_resource to read its resource with URI "${RESOURCE_URI}". Then complete the task.`,
			})

			await waitFor(() => completed, { timeout: 60_000 })

			assert.ok(
				responses.some((response) => response.includes(`echo[v1]: ${nonce}`)),
				`The echo tool result should contain the nonce. Got: ${responses.join(" | ").substring(0, 300)}`,
			)
			assert.ok(
				responses.some((response) => response.includes(RESOURCE_TEXT)),
				`The resource text should have been read. Got: ${responses.join(" | ").substring(0, 300)}`,
			)
			assert.strictEqual(errorOccurred, null, "No errors should have occurred")
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}
	}

	function assertModernRequests(requests: WireEntry[]) {
		assert.ok(requests.length > 0, "The server should have received requests")

		for (const { message } of requests) {
			const meta = message!.params?._meta
			assert.ok(meta, message!.method)
			assert.strictEqual(meta["io.modelcontextprotocol/protocolVersion"], PROTOCOL, message!.method)
			assert.ok(meta["io.modelcontextprotocol/clientCapabilities"], message!.method)
			const clientInfo = meta["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined
			assert.strictEqual(clientInfo?.name, "Roo Code", message!.method)
		}
	}

	const requestsIn = (wire: WireEntry[]) => wire.filter((e) => e.message?.method && e.message.id !== undefined)

	/** Keep the wire log when MCP_E2E_EVIDENCE_DIR is set. */
	async function saveWireLog(wireLog: string, name: string) {
		const evidenceDir = process.env.MCP_E2E_EVIDENCE_DIR

		if (evidenceDir) {
			await fs.mkdir(evidenceDir, { recursive: true })
			await fs.copyFile(wireLog, path.join(evidenceDir, name)).catch(() => {})
		}
	}

	test("Should use a tool and a resource of a modern stdio server", async function () {
		const wireLog = path.join(tempDir, "modern-stdio.wire.jsonl")

		try {
			await useServer({ type: "stdio", command: "node", args: [FIXTURE, "stdio", "--log", wireLog] }, wireLog)

			const wire = await readWire(wireLog)
			const sessionPids = new Set(wire.filter((e) => e.message?.method === "tools/list").map((e) => e.pid))

			assert.ok(!wire.some((e) => e.message?.method === "initialize"), "No initialize should be sent")
			assert.ok(
				wire.some((e) => e.message?.method === "server/discover" && !sessionPids.has(e.pid)),
				"A sibling process should have received server/discover",
			)
			assertModernRequests(requestsIn(wire).filter((e) => sessionPids.has(e.pid)))
		} finally {
			await saveWireLog(wireLog, "modern-stdio.wire.jsonl")
		}
	})

	test("Should use a tool and a resource of a modern Streamable HTTP server", async function () {
		const wireLog = path.join(tempDir, "modern-http.wire.jsonl")

		try {
			const url = await startHttpServer(wireLog)
			await useServer({ type: "streamable-http", url }, wireLog)

			const wire = await readWire(wireLog)
			const http = wire.filter((e) => e.event === "http")

			assert.ok(!wire.some((e) => e.message?.method === "initialize"), "No initialize should be sent")
			assert.ok(http.length > 0, "The server should have received HTTP requests")

			for (const { method, headers = {} } of http) {
				assert.strictEqual(method, "POST", "Only POST should be used")
				assert.strictEqual(headers["mcp-protocol-version"], PROTOCOL)
				assert.ok(headers["mcp-method"], "Mcp-Method should be sent")
				assert.strictEqual(headers["mcp-session-id"], undefined, "No session id should be sent")

				if (["tools/call", "resources/read"].includes(headers["mcp-method"]!)) {
					assert.ok(headers["mcp-name"], "Mcp-Name should be sent")
				}
			}

			assertModernRequests(requestsIn(wire))
		} finally {
			await saveWireLog(wireLog, "modern-http.wire.jsonl")
		}
	})
})
