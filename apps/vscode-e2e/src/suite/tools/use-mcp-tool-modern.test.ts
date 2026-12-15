import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

// apps/vscode-e2e/fixtures/mcp, seen from out/suite/tools.
const FIXTURE = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")
const PROTOCOL = "2026-07-28"
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "roo-mcp-fixture resource: amber-lighthouse-4417"

type WireRecord = {
	pid: number
	event: string
	method?: string
	headers?: Record<string, string>
	message?: {
		id?: number | string
		method?: string
		params?: { name?: string; arguments?: { text?: string }; _meta?: Record<string, unknown> }
	}
}

suite("Roo Code use_mcp_tool Tool (MCP 2026-07-28)", function () {
	setDefaultSuiteTimeout(this)

	let logDir: string
	let mcpConfig: string
	let httpServer: ChildProcess | undefined

	suiteSetup(async () => {
		logDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-modern-"))

		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "The test needs a workspace folder")

		mcpConfig = path.join(workspaceDir, ".roo", "mcp.json")
		await fs.mkdir(path.dirname(mcpConfig), { recursive: true })
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await fs.rm(mcpConfig, { force: true })
		await sleep(2000) // Let the hub disconnect before the servers and logs go away
		httpServer?.kill()
		await fs.rm(logDir, { recursive: true, force: true })
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await sleep(100)
	})

	const readWireLog = async (wireLog: string): Promise<WireRecord[]> => {
		const text = await fs.readFile(wireLog, "utf-8").catch(() => "")

		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
	}

	/** Connects the hub to one server, runs echo and a resource read, and returns the wire log. */
	const runAgainst = async (serverName: string, server: object, wireLog: string): Promise<WireRecord[]> => {
		const api = globalThis.api
		const nonce = `nonce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
		const responses: string[] = []
		let completed = false

		// A tool call is auto-approved only if the server's config lists it in alwaysAllow.
		const mcpServers = { [serverName]: { ...server, alwaysAllow: ["echo"] } }
		await fs.writeFile(mcpConfig, JSON.stringify({ mcpServers }, null, 2))
		await waitFor(
			async () => (await readWireLog(wireLog)).some((r) => r.message?.method === "resources/templates/list"),
			{ timeout: 30_000 },
		)

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type === "say" && message.say === "mcp_server_response" && message.text) {
				responses.push(message.text)
			}

			if (message.type === "say" && message.say === "completion_result") {
				completed = true
			}
		}
		api.on(RooCodeEventName.Message, messageHandler)

		try {
			await api.startNewTask({
				configuration: { mode: "ask", autoApprovalEnabled: true, alwaysAllowMcp: true, mcpEnabled: true },
				text: `Use the MCP server named "${serverName}". First call its tool "echo" with the argument text set to exactly "${nonce}". Then read the resource "${RESOURCE_URI}" from the same server. Then finish, repeating both results. Do not use other tools.`,
			})
			await waitFor(() => completed, { timeout: 90_000 })
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}

		assert.ok(
			responses.some((r) => r.includes(nonce)),
			"The echo result should contain the nonce",
		)
		assert.ok(
			responses.some((r) => r.includes(RESOURCE_TEXT)),
			"The resource read should return the resource text",
		)

		const wire = await readWireLog(wireLog)
		const requests = wire.filter((r) => r.message?.method && r.message.id !== undefined)

		assert.ok(
			requests.some((r) => r.message?.method === "tools/call" && r.message.params?.arguments?.text === nonce),
			"The server should have received the echo call",
		)
		assert.ok(!wire.some((r) => r.message?.method === "initialize"), "No initialize handshake")
		assert.ok(
			requests.some((r) => r.message?.method === "server/discover"),
			"The client should have sent server/discover",
		)

		for (const { message } of requests) {
			const meta = message?.params?._meta
			assert.strictEqual(meta?.["io.modelcontextprotocol/protocolVersion"], PROTOCOL, message?.method)
			assert.ok(meta?.["io.modelcontextprotocol/clientCapabilities"], message?.method)
			assert.ok(meta?.["io.modelcontextprotocol/clientInfo"], message?.method)
		}

		return wire
	}

	test("Should call a tool and read a resource over stdio with the 2026-07-28 protocol", async function () {
		const wireLog = path.join(logDir, "stdio.jsonl")
		const server = { command: "node", args: [FIXTURE, "--transport", "stdio", "--log", wireLog] }

		const wire = await runAgainst("modern-stdio", server, wireLog)

		const sessionPid = wire.find((r) => r.message?.method === "tools/call")?.pid
		assert.ok(
			wire.some((r) => r.message?.method === "server/discover" && r.pid !== sessionPid),
			"A sibling process should have been probed",
		)
	})

	test("Should call a tool and read a resource over Streamable HTTP with the 2026-07-28 protocol", async function () {
		const wireLog = path.join(logDir, "http.jsonl")
		httpServer = spawn("node", [FIXTURE, "--transport", "http", "--log", wireLog], {
			stdio: ["ignore", "pipe", "inherit"],
		})

		const port = await new Promise<number>((resolve, reject) => {
			httpServer?.once("error", reject)
			httpServer?.stdout?.once("data", (data) => resolve(JSON.parse(String(data)).port))
		})

		const server = { type: "streamable-http", url: `http://127.0.0.1:${port}/mcp` }
		const wire = await runAgainst("modern-http", server, wireLog)
		const http = wire.filter((r) => r.event === "http")

		assert.ok(
			http.every((r) => r.method === "POST"),
			"Only POST requests",
		)
		assert.ok(
			http.every((r) => !r.headers?.["mcp-session-id"]),
			"No session id",
		)

		for (const r of http.filter((r) => r.message?.id !== undefined)) {
			assert.strictEqual(r.headers?.["mcp-protocol-version"], PROTOCOL)
			assert.strictEqual(r.headers?.["mcp-method"], r.message?.method)
		}
	})
})
