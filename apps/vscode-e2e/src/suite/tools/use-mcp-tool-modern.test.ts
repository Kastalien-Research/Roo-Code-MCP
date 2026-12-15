// MCP 2026-07-28 end to end: the fixtures in fixtures/mcp/modern-server.mjs
// refuse the 2025 handshake, so these pass only if Roo speaks 2026-07-28.
// Set MCP_E2E_WIRE_DIR to keep the fixtures' wire logs as evidence.
import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import { randomUUID } from "crypto"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"

import type { ClineMessage } from "@roo-code/types"

import { RooCodeEventName } from "../events"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

const FIXTURE = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "FIXTURE-RESOURCE-TEXT"

type McpAsk = { serverName?: string; toolName?: string; uri?: string }

type WireRecord = {
	pid: number
	kind: string
	request?: number
	method?: string
	id?: number | string
	meta?: Record<string, unknown>
	httpMethod?: string
	headers?: Record<string, string>
}

async function readWire(file: string): Promise<WireRecord[]> {
	const text = await fs.readFile(file, "utf-8").catch(() => "")
	return text
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line))
}

function assertModernRequests(records: WireRecord[]) {
	const requests = records.filter((r) => r.kind === "message" && r.method && r.id !== undefined)
	assert.ok(requests.length > 0, "the server should have received requests")

	for (const request of requests) {
		const meta = request.meta ?? {}
		assert.strictEqual(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28", `_meta of ${request.method}`)
		assert.ok(meta["io.modelcontextprotocol/clientCapabilities"], `clientCapabilities of ${request.method}`)
		assert.strictEqual(
			(meta["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined)?.name,
			"Roo Code",
			`clientInfo of ${request.method}`,
		)
	}

	assert.ok(!records.some((r) => r.method === "initialize"), "no initialize handshake should be sent")
}

/** Runs one task to completion and returns what the MCP tool was asked for and answered. */
async function runMcpTask(text: string) {
	const api = globalThis.api
	const asks: McpAsk[] = []
	const responses: string[] = []
	let completed = false

	const messageHandler = ({ message }: { message: ClineMessage }) => {
		if (message.type === "ask" && message.ask === "use_mcp_server" && !message.partial && message.text) {
			asks.push(JSON.parse(message.text))
		}
		if (message.type === "say" && message.say === "mcp_server_response") {
			responses.push(message.text ?? "")
		}
		if (message.type === "say" && message.say === "completion_result") {
			completed = true
		}
		if (message.type === "say" && message.say === "error") {
			console.error("Error:", message.text)
		}
	}
	api.on(RooCodeEventName.Message, messageHandler)

	try {
		await api.startNewTask({
			configuration: { mode: "code", autoApprovalEnabled: true, alwaysAllowMcp: true, mcpEnabled: true },
			text,
		})
		await waitFor(() => completed, { timeout: 60_000 })
	} finally {
		api.off(RooCodeEventName.Message, messageHandler)
	}

	return { asks, responses }
}

suite("Roo Code use_mcp_tool Tool (MCP 2026-07-28)", function () {
	setDefaultSuiteTimeout(this)

	let wireDir: string
	let tempDir: string | undefined
	let mcpConfig: string
	let httpServer: ChildProcess | undefined
	const wire = { stdio: "", http: "" }

	suiteSetup(async () => {
		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "a workspace folder is required")

		// Wire logs stay outside the workspace, which holds only .roo/mcp.json.
		if (process.env.MCP_E2E_WIRE_DIR) {
			wireDir = path.resolve(process.env.MCP_E2E_WIRE_DIR)
			await fs.mkdir(wireDir, { recursive: true })
		} else {
			tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-modern-"))
			wireDir = tempDir
		}
		wire.stdio = path.join(wireDir, "e2e-modern-stdio.jsonl")
		wire.http = path.join(wireDir, "e2e-modern-http.jsonl")
		await Promise.all(Object.values(wire).map((file) => fs.rm(file, { force: true })))

		httpServer = spawn("node", [FIXTURE, "--transport", "http", "--log", wire.http], {
			stdio: ["ignore", "pipe", "inherit"],
		})
		const url = await new Promise<string>((resolve, reject) => {
			let output = ""
			httpServer!.stdout!.on("data", (chunk) => {
				output += chunk
				if (output.includes("\n")) resolve(JSON.parse(output.split("\n")[0]!).url)
			})
			httpServer!.on("error", reject)
			httpServer!.on("exit", (code) => reject(new Error(`HTTP fixture exited with ${code}`)))
		})

		mcpConfig = path.join(workspaceDir, ".roo", "mcp.json")
		await fs.mkdir(path.dirname(mcpConfig), { recursive: true })
		const alwaysAllow = ["echo", "slow"]
		await fs.writeFile(
			mcpConfig,
			JSON.stringify(
				{
					mcpServers: {
						"modern-stdio": { command: "node", args: [FIXTURE, "--log", wire.stdio], alwaysAllow },
						"modern-http": { type: "streamable-http", url, alwaysAllow },
					},
				},
				null,
				2,
			),
		)

		// Ready once both servers have been asked for their tools.
		await waitFor(
			async () =>
				(await readWire(wire.stdio)).some((r) => r.method === "tools/list") &&
				(await readWire(wire.http)).some((r) => r.method === "tools/list"),
			{ timeout: 60_000 },
		)
		await sleep(1000)
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}
		if (mcpConfig) await fs.rm(path.dirname(mcpConfig), { recursive: true, force: true })
		httpServer?.kill()
		if (tempDir) await fs.rm(tempDir, { recursive: true, force: true })
	})

	setup(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}
		await sleep(100)
	})

	for (const server of ["modern-stdio", "modern-http"]) {
		test(`Should call the echo tool on the ${server} server`, async function () {
			const nonce = `nonce-${randomUUID()}`
			const { asks, responses } = await runMcpTask(
				`Use the MCP server "${server}": call its echo tool with the text "${nonce}", then finish with attempt_completion quoting the result. Do not use any other tool.`,
			)

			assert.ok(
				asks.some((a) => a.serverName === server && a.toolName === "echo"),
				`echo on ${server} should have been requested, got ${JSON.stringify(asks)}`,
			)
			assert.ok(
				responses.some((r) => r.includes(`echo: ${nonce}`)),
				`the response should hold the nonce, got ${JSON.stringify(responses)}`,
			)
		})

		test(`Should read a resource from the ${server} server`, async function () {
			const { asks, responses } = await runMcpTask(
				`Read the resource "${RESOURCE_URI}" from the MCP server "${server}", then finish with attempt_completion quoting its text. Do not use any other tool.`,
			)

			assert.ok(
				asks.some((a) => a.serverName === server && a.uri === RESOURCE_URI),
				`the resource on ${server} should have been requested, got ${JSON.stringify(asks)}`,
			)
			assert.ok(
				responses.some((r) => r.includes(RESOURCE_TEXT)),
				`the response should hold the resource text, got ${JSON.stringify(responses)}`,
			)
		})
	}

	test("Should have spoken 2026-07-28 over stdio", async function () {
		const records = await readWire(wire.stdio)
		const sessionPids = new Set(records.filter((r) => r.method === "tools/call").map((r) => r.pid))

		assert.ok(
			records.some((r) => r.method === "server/discover" && !sessionPids.has(r.pid)),
			"a sibling process should have received server/discover",
		)
		assertModernRequests(records.filter((r) => sessionPids.has(r.pid)))
		assert.ok(!records.some((r) => r.method === "initialize"), "no initialize handshake should be sent")
	})

	test("Should have spoken 2026-07-28 over Streamable HTTP", async function () {
		const records = await readWire(wire.http)
		const requests = records.filter((r) => r.kind === "http")
		assert.ok(requests.length > 0, "the server should have received HTTP requests")

		for (const request of requests) {
			const body = records.find((r) => r.kind === "message" && r.request === request.request)
			const headers = request.headers ?? {}
			assert.strictEqual(request.httpMethod, "POST", "only POST should be used")
			assert.strictEqual(headers["mcp-protocol-version"], "2026-07-28")
			assert.strictEqual(headers["mcp-method"], body?.method)
			assert.ok(!("mcp-session-id" in headers), "no session id should be sent")

			if (body?.method === "tools/call" || body?.method === "resources/read") {
				assert.ok(headers["mcp-name"], `Mcp-Name on ${body.method}`)
			}
		}

		assertModernRequests(records)
	})
})
