import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

// The 2026-07-28-only fixture server (apps/vscode-e2e/fixtures/mcp), checked
// both from the task's messages and from the server's wire log.

const SERVER = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "Fixture resource: the grey heron stands in the shallow water."
const PROTOCOL = "2026-07-28"
const META = "io.modelcontextprotocol/"

type WireEntry = {
	ts: number
	pid: number
	event: string
	method?: string
	headers?: Record<string, string>
	http?: { method: string; headers: Record<string, string> }
	message?: { id?: number | string; method?: string; params?: { _meta?: Record<string, { name?: string } | string> } }
}

async function readWire(file: string): Promise<WireEntry[]> {
	const text = await fs.readFile(file, "utf-8").catch(() => "")
	return text
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

const requests = (wire: WireEntry[]) =>
	wire.filter((entry) => entry.event === "in" && entry.message?.method && entry.message.id !== undefined)

function assertModernSession(wire: WireEntry[]) {
	const all = requests(wire)
	const sessionPid = all.find((entry) => entry.message?.method === "tools/call")?.pid
	const session = all.filter((entry) => entry.pid === sessionPid)

	assert.ok(sessionPid, "The server should have received tools/call")
	assert.ok(!all.some((entry) => entry.message?.method === "initialize"), "No initialize should be sent")

	for (const { message } of session) {
		const meta = message?.params?._meta
		assert.strictEqual(meta?.[`${META}protocolVersion`], PROTOCOL, `${message?.method}: protocolVersion`)
		assert.ok(meta?.[`${META}clientCapabilities`], `${message?.method}: clientCapabilities`)
		const clientInfo = meta?.[`${META}clientInfo`] as { name?: string } | undefined
		assert.strictEqual(clientInfo?.name, "Roo Code", `${message?.method}: clientInfo`)
	}
}

suite("Roo Code use_mcp_tool Tool with 2026-07-28 fixture servers", function () {
	setDefaultSuiteTimeout(this)

	let logDir: string
	let configPath: string
	let httpServer: ChildProcess | undefined

	suiteSetup(async () => {
		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "A workspace folder is required")

		// Set MCP_WIRE_DIR to keep the wire logs.
		logDir = process.env.MCP_WIRE_DIR || (await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-wire-")))
		await fs.mkdir(logDir, { recursive: true })

		configPath = path.join(workspaceDir, ".roo", "mcp.json")
		await fs.mkdir(path.dirname(configPath), { recursive: true })
	})

	const writeConfig = (mcpServers: Record<string, unknown>) =>
		fs.writeFile(configPath, JSON.stringify({ mcpServers }, null, 2))

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await writeConfig({})
		httpServer?.kill()
		httpServer = undefined
		await sleep(1_000)
	})

	suiteTeardown(async () => {
		await fs.rm(path.dirname(configPath), { recursive: true, force: true })

		if (!process.env.MCP_WIRE_DIR) {
			await fs.rm(logDir, { recursive: true, force: true })
		}
	})

	// Configure the server, wait for the hub to connect, run one task and check it.
	async function useFixture(server: Record<string, unknown>, wireLog: string) {
		const api = globalThis.api
		const nonce = `nonce-${Date.now()}`
		const responses: string[] = []
		let completed = false
		let errorOccurred: string | null = null

		await writeConfig({ fixture: { ...server, alwaysAllow: ["echo"] } })

		await waitFor(
			async () => requests(await readWire(wireLog)).some((entry) => entry.message?.method === "tools/list"),
			{ timeout: 30_000 },
		)
		await sleep(1_000)

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.partial) {
				return
			}

			if (message.type === "say" && message.say === "mcp_server_response") {
				responses.push(message.text ?? "")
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
			await api.startNewTask({
				configuration: {
					mode: "code",
					autoApprovalEnabled: true,
					alwaysAllowMcp: true,
					mcpEnabled: true,
				},
				text: `Use the MCP server "fixture": call its "echo" tool with text "${nonce}", then read its resource "${RESOURCE_URI}", then complete the task quoting both results. Do nothing else.`,
			})

			await waitFor(() => completed, { timeout: 60_000 })

			assert.ok(
				responses.some((response) => response.includes(`echo: ${nonce}`)),
				`The echo tool result should contain the nonce. Got: ${JSON.stringify(responses)}`,
			)
			assert.ok(
				responses.some((response) => response.includes(RESOURCE_TEXT)),
				`The resource read should return its text. Got: ${JSON.stringify(responses)}`,
			)
			assert.strictEqual(errorOccurred, null, "No errors should have occurred")
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}
	}

	test("Should use a modern stdio server over 2026-07-28", async function () {
		const wireLog = path.join(logDir, `modern-stdio-${Date.now()}.jsonl`)

		await useFixture({ command: "node", args: [SERVER, "--log", wireLog] }, wireLog)

		const wire = await readWire(wireLog)
		assertModernSession(wire)

		const sessionPid = requests(wire).find((entry) => entry.message?.method === "tools/call")?.pid
		assert.ok(
			requests(wire).some((entry) => entry.pid !== sessionPid && entry.message?.method === "server/discover"),
			"A sibling process should have received server/discover",
		)
	})

	test("Should use a modern Streamable HTTP server over 2026-07-28", async function () {
		const wireLog = path.join(logDir, `modern-http-${Date.now()}.jsonl`)
		let stdout = ""

		httpServer = spawn("node", [SERVER, "--transport", "http", "--log", wireLog], {
			stdio: ["ignore", "pipe", "inherit"],
		})
		httpServer.stdout?.on("data", (chunk) => (stdout += chunk))
		await waitFor(() => stdout.includes("\n"), { timeout: 15_000 })
		const { url } = JSON.parse(stdout.split("\n")[0]!)

		await useFixture({ type: "streamable-http", url }, wireLog)

		const wire = await readWire(wireLog)
		assertModernSession(wire)

		const http = wire.filter((entry) => entry.event === "http")
		assert.ok(
			http.every((entry) => entry.method === "POST"),
			"Only POST should be used",
		)
		assert.ok(
			http.every((entry) => !entry.headers?.["mcp-session-id"]),
			"No Mcp-Session-Id should be sent",
		)

		for (const { message, http: request } of requests(wire)) {
			const headers = request?.headers ?? {}
			assert.strictEqual(headers["mcp-protocol-version"], PROTOCOL, `${message?.method}: MCP-Protocol-Version`)
			assert.strictEqual(headers["mcp-method"], message?.method, `${message?.method}: Mcp-Method`)

			if (message?.method === "tools/call" || message?.method === "resources/read") {
				assert.ok(headers["mcp-name"], `${message.method}: Mcp-Name`)
			}
		}
	})
})
