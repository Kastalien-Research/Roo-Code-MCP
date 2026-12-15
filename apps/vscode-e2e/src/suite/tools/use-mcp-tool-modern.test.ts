import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

// Compiled to out/suite/tools, so three levels up is apps/vscode-e2e.
const MODERN_SERVER = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "FIXTURE-RESOURCE-7f3a9c: hello from the fixture resource"
const PROTOCOL_VERSION = "2026-07-28"
const META = "io.modelcontextprotocol/"

type WireRecord = {
	pid: number
	kind: string
	method?: string
	headers?: Record<string, string>
	message?: {
		id?: number | string
		method?: string
		params?: { _meta?: Record<string, unknown> }
	}
}

async function readWire(file: string): Promise<WireRecord[]> {
	const content = await fs.readFile(file, "utf-8").catch(() => "")

	return content
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as WireRecord)
}

const withMethod = (wire: WireRecord[], method: string) => wire.filter((record) => record.message?.method === method)

function startHttpServer(wireLog: string): Promise<{ child: ChildProcess; url: string }> {
	const child = spawn("node", [MODERN_SERVER, "--transport", "http", "--wire-log", wireLog], {
		stdio: ["pipe", "pipe", "inherit"],
		env: { ...process.env, MCP_EXIT_ON_STDIN_END: "1" },
	})

	return new Promise((resolve, reject) => {
		child.stdout!.once("data", (data: Buffer) => resolve({ child, url: JSON.parse(data.toString()).url }))
		child.once("error", reject)
		child.once("exit", (code) => reject(new Error(`modern HTTP fixture exited with code ${code}`)))
	})
}

/** Asks the model to use one server, and returns every MCP response the task produced. */
async function useServer(serverName: string, nonce: string): Promise<string[]> {
	const api = globalThis.api
	const responses: string[] = []
	let completed = false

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
			text: `You have an MCP server named "${serverName}". First call its "echo" tool with the text "${nonce}". Then read its resource "${RESOURCE_URI}". Then finish with attempt_completion, quoting both results exactly.`,
		})

		await waitFor(() => completed, { timeout: 60_000 })
	} finally {
		api.off(RooCodeEventName.Message, messageHandler)
	}

	return responses
}

function assertResponses(responses: string[], nonce: string) {
	assert.ok(
		responses.some((response) => response.includes(`echo: ${nonce}`)),
		`Expected the echo result for ${nonce}. Got: ${JSON.stringify(responses)}`,
	)
	assert.ok(
		responses.some((response) => response.includes(RESOURCE_TEXT)),
		`Expected the resource text. Got: ${JSON.stringify(responses)}`,
	)
}

suite("Roo Code MCP 2026-07-28 servers", function () {
	setDefaultSuiteTimeout(this)

	let logDir: string
	let rooDir: string
	let stdioLog: string
	let httpLog: string
	let httpServer: ChildProcess | undefined

	suiteSetup(async () => {
		// Wire logs stay outside the workspace, which holds only .roo/mcp.json.
		logDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-wire-"))
		stdioLog = path.join(logDir, "stdio.jsonl")
		httpLog = path.join(logDir, "http.jsonl")

		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "The test run should have opened a workspace folder")
		rooDir = path.join(workspaceDir, ".roo")

		const http = await startHttpServer(httpLog)
		httpServer = http.child

		const mcpConfig = {
			mcpServers: {
				"modern-stdio": {
					command: "node",
					args: [MODERN_SERVER],
					env: { MCP_WIRE_LOG: stdioLog },
					alwaysAllow: ["echo"],
				},
				"modern-http": { type: "streamable-http", url: http.url, alwaysAllow: ["echo"] },
			},
		}

		await fs.mkdir(rooDir, { recursive: true })
		await fs.writeFile(path.join(rooDir, "mcp.json"), JSON.stringify(mcpConfig, null, 2))

		// The templates list is the last request of a successful connect.
		await waitFor(
			async () =>
				withMethod(await readWire(stdioLog), "resources/templates/list").length > 0 &&
				withMethod(await readWire(httpLog), "resources/templates/list").length > 0,
			{ timeout: 60_000 },
		)
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		if (rooDir) {
			await fs.rm(rooDir, { recursive: true, force: true })
		}

		httpServer?.kill()
		// The fixture servers may still be appending their exit records, so retry a removal that finds a new file.
		await fs.rm(logDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}
	})

	test("Should call a tool and read a resource on a modern stdio server", async function () {
		const nonce = `nonce-stdio-${Date.now()}`
		assertResponses(await useServer("modern-stdio", nonce), nonce)

		const wire = await readWire(stdioLog)
		const sessionPid = withMethod(wire, "tools/call")[0]?.pid
		const requests = wire.filter((record) => record.pid === sessionPid && record.message?.id !== undefined)

		assert.ok(
			withMethod(wire, "server/discover").some((record) => record.pid !== sessionPid),
			"A sibling process should have received server/discover",
		)
		assert.ok(requests.length > 0, "The session process should have received requests")

		for (const { message } of requests) {
			const meta = message?.params?._meta
			assert.strictEqual(meta?.[`${META}protocolVersion`], PROTOCOL_VERSION, `${message?.method} _meta`)
			assert.ok(meta?.[`${META}clientCapabilities`], `${message?.method} clientCapabilities`)
			assert.strictEqual((meta?.[`${META}clientInfo`] as { name?: string })?.name, "Roo Code")
		}

		assert.strictEqual(withMethod(wire, "initialize").length, 0, "No initialize handshake expected")
	})

	test("Should call a tool and read a resource on a modern Streamable HTTP server", async function () {
		const nonce = `nonce-http-${Date.now()}`
		assertResponses(await useServer("modern-http", nonce), nonce)

		const wire = await readWire(httpLog)
		const requests = wire.filter((record) => record.kind === "http")

		assert.ok(requests.length > 0, "The server should have received requests")

		for (const request of requests) {
			assert.strictEqual(request.method, "POST", "Only POST expected")
			assert.strictEqual(request.headers?.["mcp-protocol-version"], PROTOCOL_VERSION)
			assert.ok(request.headers?.["mcp-method"], "Mcp-Method header expected")
			assert.strictEqual(request.headers?.["mcp-session-id"], undefined, "No session id expected")

			if (["tools/call", "resources/read"].includes(request.message?.method ?? "")) {
				assert.ok(request.headers?.["mcp-name"], "Mcp-Name header expected")
			}
		}

		assert.strictEqual(withMethod(wire, "initialize").length, 0, "No initialize handshake expected")
	})
})
