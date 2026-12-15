import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import type { ClineMessage } from "@roo-code/types"

import { RooCodeEventName } from "../events"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

const FIXTURES = path.resolve(__dirname, "../../../fixtures/mcp")
const PROTOCOL = "2026-07-28"
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "FIXTURE-RESOURCE-TEXT-b41c"

type WireRecord = {
	pid: number
	kind: string
	method?: string
	headers?: Record<string, string>
	message?: { id?: number | string; method?: string; params?: { _meta?: Record<string, unknown> } }
}

suite("Roo Code use_mcp_tool Tool with 2026-07-28 fixture servers", function () {
	setDefaultSuiteTimeout(this)

	let tempDir: string
	let rooDir: string
	let stdioLog: string
	let httpLog: string
	let httpServer: ChildProcess | undefined

	const readWireLog = async (file: string): Promise<WireRecord[]> => {
		const text = await fs.readFile(file, "utf8").catch(() => "")

		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as WireRecord)
	}

	// The hub lists tools, resources and templates right after it connects.
	const hasListed = async (file: string) =>
		(await readWireLog(file)).some((r) => r.message?.method === "resources/templates/list")

	suiteSetup(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-fixtures-"))
		stdioLog = path.join(tempDir, "modern-stdio.wire.jsonl")
		httpLog = path.join(tempDir, "modern-http.wire.jsonl")

		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || tempDir
		rooDir = path.join(workspaceDir, ".roo")
		await fs.mkdir(rooDir, { recursive: true })

		const server = path.join(FIXTURES, "modern-server.mjs")
		httpServer = spawn("node", [server, "--transport", "http", "--log", httpLog], {
			stdio: ["ignore", "pipe", "inherit"],
		})

		const url = await new Promise<string>((resolve, reject) => {
			httpServer!.stdout!.once("data", (data) => resolve(JSON.parse(data.toString()).url))
			httpServer!.once("error", reject)
			httpServer!.once("exit", (code) => reject(new Error(`fixture server exited ${code}`)))
		})

		const mcpConfig = {
			mcpServers: {
				"fixture-modern-stdio": {
					command: "node",
					args: [server, "--transport", "stdio", "--log", stdioLog],
					alwaysAllow: ["echo", "slow"],
				},
				"fixture-modern-http": {
					type: "streamable-http",
					url,
					alwaysAllow: ["echo", "slow"],
				},
			},
		}

		// The hub watches .roo/mcp.json, so writing it connects the servers.
		await fs.writeFile(path.join(rooDir, "mcp.json"), JSON.stringify(mcpConfig, null, 2))
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await fs.rm(rooDir, { recursive: true, force: true })
		await sleep(1_000)
		httpServer?.kill("SIGTERM")

		// Keep the wire logs when the runner asks for them.
		const evidenceDir = process.env.MCP_E2E_EVIDENCE_DIR

		if (evidenceDir) {
			await fs.mkdir(evidenceDir, { recursive: true })

			for (const log of [stdioLog, httpLog]) {
				await fs.copyFile(log, path.join(evidenceDir, path.basename(log))).catch(() => {})
			}
		}

		await fs.rm(tempDir, { recursive: true, force: true })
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

	// Uses echo and the resource on one server, asserting on the MCP responses.
	const useServer = async (serverName: string, log: string) => {
		const api = globalThis.api
		const nonce = `nonce-${Date.now().toString(36)}`
		const responses: string[] = []
		let completed = false
		let errorOccurred: string | null = null

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type === "say" && message.say === "mcp_server_response" && message.text) {
				responses.push(message.text)
				console.log("MCP server response received:", message.text.substring(0, 200))
			}

			if (message.type === "say" && message.say === "completion_result") {
				completed = true
			}

			if (message.type === "say" && message.say === "error") {
				errorOccurred = message.text || "Unknown error"
				console.error("Error:", message.text)
			}
		}
		api.on(RooCodeEventName.Message, messageHandler)

		try {
			await waitFor(() => hasListed(log), { timeout: 45_000 })
			await sleep(1_000)

			await api.startNewTask({
				configuration: {
					mode: "code",
					autoApprovalEnabled: true,
					alwaysAllowMcp: true,
					mcpEnabled: true,
				},
				text: `Use only the MCP server "${serverName}". First call its echo tool with message "${nonce}". Then read its resource ${RESOURCE_URI} with access_mcp_resource. Then complete the task.`,
			})

			await waitFor(() => completed, { timeout: 90_000 })

			assert.ok(
				responses.some((r) => r.includes(`echo: ${nonce}`)),
				`The echo tool result should contain the nonce. Got: ${JSON.stringify(responses)}`,
			)
			assert.ok(
				responses.some((r) => r.includes(RESOURCE_TEXT)),
				`The resource text should have been read. Got: ${JSON.stringify(responses)}`,
			)
			assert.strictEqual(errorOccurred, null, "No errors should have occurred")
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}
	}

	const requestsIn = (records: WireRecord[]) =>
		records.filter((r) => r.kind === "in" && r.message?.method && r.message.id !== undefined)

	const assertEnvelope = (requests: WireRecord[]) => {
		assert.ok(requests.length > 0, "The server should have received requests")

		for (const { message } of requests) {
			const meta = message!.params?._meta
			assert.strictEqual(meta?.["io.modelcontextprotocol/protocolVersion"], PROTOCOL, message!.method)
			assert.strictEqual(
				(meta?.["io.modelcontextprotocol/clientInfo"] as { name?: string })?.name,
				"Roo Code",
				message!.method,
			)
			assert.ok(meta?.["io.modelcontextprotocol/clientCapabilities"], message!.method)
		}
	}

	test("Should use a 2026-07-28 stdio server", async function () {
		await useServer("fixture-modern-stdio", stdioLog)

		const records = await readWireLog(stdioLog)
		const requests = requestsIn(records)
		const sessionPid = requests.find((r) => r.message!.method === "tools/call")?.pid

		assert.ok(sessionPid, "tools/call should have reached the server")
		assert.ok(
			requests.some((r) => r.message!.method === "server/discover" && r.pid !== sessionPid),
			"A sibling process should have received server/discover",
		)
		assertEnvelope(requests.filter((r) => r.pid === sessionPid))
		assert.ok(!records.some((r) => r.message?.method === "initialize"), "initialize should not be sent")
	})

	test("Should use a 2026-07-28 Streamable HTTP server", async function () {
		await useServer("fixture-modern-http", httpLog)

		const records = await readWireLog(httpLog)
		const http = records.filter((r) => r.kind === "http")

		assert.deepStrictEqual([...new Set(http.map((r) => r.method))], ["POST"], "Only POST should be used")

		for (const request of http) {
			assert.strictEqual(request.headers?.["mcp-protocol-version"], PROTOCOL)
			assert.ok(request.headers?.["mcp-method"], "Mcp-Method should be set")
			assert.strictEqual(request.headers?.["mcp-session-id"], undefined, "No session id should be sent")
		}

		assert.ok(
			http.some((r) => r.headers?.["mcp-method"] === "tools/call" && r.headers["mcp-name"] === "echo"),
			"tools/call should carry Mcp-Name",
		)
		assertEnvelope(requestsIn(records))
		assert.ok(!records.some((r) => r.message?.method === "initialize"), "initialize should not be sent")
	})
})
