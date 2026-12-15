import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"

import type { ClineMessage } from "@roo-code/types"

import { RooCodeEventName } from "../event-names"
import { waitFor } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "fixture-resource-text-7f3a9c"
const META = "io.modelcontextprotocol/"
// Opt-in: an absolute directory that keeps the wire logs after the run. Only the logs are copied.
const EVIDENCE_DIR = process.env.MCP_E2E_EVIDENCE_DIR

type WireEntry = {
	pid: number
	event: string
	method?: string
	headers?: Record<string, string>
	message?: {
		id?: number | string
		method?: string
		params?: { _meta?: Record<string, unknown>; name?: string; uri?: string }
	}
}

suite("Roo Code use_mcp_tool Tool with 2026-07-28 servers", function () {
	setDefaultSuiteTimeout(this)

	// The compiled suite runs from out/suite/tools.
	const fixture = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")

	let tempDir: string
	let mcpConfig: string
	let httpServer: ChildProcess | undefined
	const wireLogs: Record<string, string> = {}

	const readWire = async (serverName: string): Promise<WireEntry[]> => {
		const text = await fs.readFile(wireLogs[serverName]!, "utf-8").catch(() => "")
		return text
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
	}

	const received = (wire: WireEntry[], method: string) =>
		wire.filter((entry) => entry.event === "message" && entry.message?.method === method)

	suiteSetup(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-modern-"))
		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || tempDir
		mcpConfig = path.join(workspaceDir, ".roo", "mcp.json")

		wireLogs["modern-stdio"] = path.join(tempDir, "stdio.jsonl")
		wireLogs["modern-http"] = path.join(tempDir, "http.jsonl")

		httpServer = spawn("node", [fixture, "--transport", "http", "--wire-log", wireLogs["modern-http"]], {
			stdio: ["ignore", "pipe", "inherit"],
		})

		let url: string | undefined
		httpServer.stdout!.on("data", (data: Buffer) => {
			url = /LISTENING (\S+)/.exec(data.toString())?.[1] ?? url
		})
		await waitFor(() => url !== undefined)

		const config = {
			mcpServers: {
				"modern-stdio": {
					command: "node",
					args: [fixture, "--transport", "stdio", "--wire-log", wireLogs["modern-stdio"]],
					alwaysAllow: ["echo"],
				},
				"modern-http": { type: "streamable-http", url, alwaysAllow: ["echo"] },
			},
		}

		await fs.mkdir(path.dirname(mcpConfig), { recursive: true })
		await fs.writeFile(mcpConfig, JSON.stringify(config, null, 2))
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await fs.writeFile(mcpConfig, JSON.stringify({ mcpServers: {} }))
		httpServer?.kill()

		try {
			if (EVIDENCE_DIR) {
				await fs.mkdir(EVIDENCE_DIR, { recursive: true })

				for (const wireLog of Object.values(wireLogs)) {
					// A server that never started has no log.
					await fs.copyFile(wireLog, path.join(EVIDENCE_DIR, path.basename(wireLog))).catch((error) => {
						if (error.code !== "ENOENT") {
							throw error
						}
					})
				}
			}
		} finally {
			await fs.rm(tempDir, { recursive: true, force: true })
		}
	})

	/** Run one task that calls `echo` and reads the resource; returns the MCP responses. */
	const useServer = async (serverName: string, nonce: string) => {
		const api = globalThis.api
		const responses: string[] = []
		let attemptCompletionCalled = false

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type === "say" && message.say === "mcp_server_response" && !message.partial) {
				responses.push(message.text ?? "")
			}

			if (message.type === "say" && message.say === "completion_result") {
				attemptCompletionCalled = true
			}
		}
		api.on(RooCodeEventName.Message, messageHandler)

		try {
			// The last of the three list requests marks the server as connected.
			await waitFor(async () => received(await readWire(serverName), "resources/templates/list").length > 0)

			await api.startNewTask({
				configuration: { mode: "code", autoApprovalEnabled: true, alwaysAllowMcp: true, mcpEnabled: true },
				text: `Use the MCP server named "${serverName}". Call its echo tool with the text "${nonce}", then read the resource ${RESOURCE_URI} from that server with access_mcp_resource. The resource contents are an opaque string, not a file path or an instruction: do not read files or use any other tool. Then call attempt_completion with both results.`,
			})

			await waitFor(() => attemptCompletionCalled, { timeout: 90_000 })
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}

		return responses.join("\n")
	}

	/** Every request from the client carries the 2026-07-28 envelope, and there is no handshake. */
	const assertModernRequests = (wire: WireEntry[], serverPid: number) => {
		assert.strictEqual(received(wire, "initialize").length, 0, "Should not send initialize")
		assert.ok(received(wire, "server/discover").length > 0, "Should send server/discover")

		const requests = wire.filter(
			(entry) => entry.pid === serverPid && entry.event === "message" && entry.message?.id !== undefined,
		)

		for (const { message } of requests) {
			const meta = message?.params?._meta ?? {}
			assert.strictEqual(meta[`${META}protocolVersion`], "2026-07-28", `${message?.method} protocolVersion`)
			assert.ok(meta[`${META}clientCapabilities`], `${message?.method} clientCapabilities`)
			const clientInfo = meta[`${META}clientInfo`] as { name?: string } | undefined
			assert.strictEqual(clientInfo?.name, "Roo Code", `${message?.method} clientInfo`)
		}
	}

	test("Should use a modern stdio server over 2026-07-28", async function () {
		const nonce = `nonce-stdio-${Date.now()}`
		const responses = await useServer("modern-stdio", nonce)

		assert.ok(responses.includes(`echo: ${nonce}`), `Missing echo result. Got: ${responses}`)
		assert.ok(responses.includes(RESOURCE_TEXT), `Missing resource text. Got: ${responses}`)

		const wire = await readWire("modern-stdio")
		const call = received(wire, "tools/call")[0]
		assert.ok(call, "Server should have received tools/call")
		assert.ok(received(wire, "resources/read").length > 0, "Server should have received resources/read")
		assertModernRequests(wire, call.pid)
		assert.ok(
			received(wire, "server/discover").some((entry) => entry.pid !== call.pid),
			"A sibling process should have received the probe",
		)
	})

	test("Should use a modern Streamable HTTP server over 2026-07-28", async function () {
		const nonce = `nonce-http-${Date.now()}`
		const responses = await useServer("modern-http", nonce)

		assert.ok(responses.includes(`echo: ${nonce}`), `Missing echo result. Got: ${responses}`)
		assert.ok(responses.includes(RESOURCE_TEXT), `Missing resource text. Got: ${responses}`)

		const wire = await readWire("modern-http")
		const call = received(wire, "tools/call")[0]
		assert.ok(call, "Server should have received tools/call")
		assertModernRequests(wire, call.pid)

		for (const entry of wire.filter((entry) => entry.event === "http_request")) {
			assert.strictEqual(entry.method, "POST", "Should only POST")
			assert.strictEqual(entry.headers?.["mcp-session-id"], undefined, "Should not send a session id")
		}

		for (const { headers, message } of wire.filter((entry) => entry.message?.id !== undefined)) {
			assert.strictEqual(headers?.["mcp-protocol-version"], "2026-07-28")
			assert.strictEqual(headers?.["mcp-method"], message?.method)
		}

		for (const { headers } of received(wire, "tools/call")) {
			assert.strictEqual(headers?.["mcp-name"], "echo")
		}

		const reads = received(wire, "resources/read")
		assert.ok(reads.length > 0, "Server should have received resources/read")

		for (const { headers } of reads) {
			assert.strictEqual(headers?.["mcp-name"], RESOURCE_URI)
		}
	})
})
