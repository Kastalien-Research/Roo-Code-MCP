import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

// Compiled to out/suite/tools, so this is apps/vscode-e2e/fixtures/mcp.
const FIXTURE_SERVER = path.resolve(__dirname, "../../../fixtures/mcp/modern-server.mjs")
const RESOURCE_TEXT = "fixture-resource: the greeting is heliotrope-lantern"

type WireRecord = {
	pid: number
	kind: "message" | "http" | "http-close" | "event"
	method?: string
	headers?: Record<string, string>
	responseHeaders?: Record<string, string>
	message?: { id?: number | string; method?: string; params?: { _meta?: Record<string, unknown> } }
}

suite("Roo Code use_mcp_tool Tool with 2026-07-28 servers", function () {
	setDefaultSuiteTimeout(this)

	let logDir: string
	let configPath: string
	let httpServer: ChildProcess | undefined

	const readWireLog = async (wireLog: string): Promise<WireRecord[]> => {
		const content = await fs.readFile(wireLog, "utf-8").catch(() => "")

		return content
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line))
	}

	const writeConfig = async (mcpServers: Record<string, unknown>) => {
		await fs.mkdir(path.dirname(configPath), { recursive: true })
		await fs.writeFile(configPath, JSON.stringify({ mcpServers }, null, 2))
	}

	const startHttpServer = async (wireLog: string): Promise<string> => {
		const child = spawn("node", [FIXTURE_SERVER, "--transport", "http", "--log", wireLog], {
			stdio: ["ignore", "pipe", "inherit"],
		})
		httpServer = child

		return new Promise((resolve, reject) => {
			child.once("error", reject)
			child.once("exit", (code) => reject(new Error(`Fixture server exited with code ${code}`)))
			child.stdout!.once("data", (data) => resolve(JSON.parse(data.toString()).url))
		})
	}

	const assertModernWire = (records: WireRecord[]) => {
		const messages = records.filter((record) => record.kind === "message")
		const requests = messages.filter((record) => record.message!.method && record.message!.id !== undefined)

		assert.ok(requests.length > 0, "The server should have received requests")
		assert.ok(!messages.some((record) => record.message!.method === "initialize"), "Should not send initialize")

		for (const { message } of requests) {
			const meta = message!.params?._meta ?? {}
			assert.strictEqual(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28", message!.method)
			assert.ok(meta["io.modelcontextprotocol/clientCapabilities"], `${message!.method}: clientCapabilities`)
			assert.strictEqual(
				(meta["io.modelcontextprotocol/clientInfo"] as { name?: string } | undefined)?.name,
				"Roo Code",
				message!.method,
			)
		}
	}

	/** Asks the model to call echo and read the resource, and asserts on what it did. */
	const runTaskAgainstFixture = async (wireLog: string) => {
		const api = globalThis.api
		const nonce = `nonce-${Date.now()}`
		const requestTypes: string[] = []
		const responses: string[] = []
		let attemptCompletionCalled = false
		let errorOccurred: string | null = null

		const messageHandler = ({ message }: { message: ClineMessage }) => {
			if (message.type === "ask" && message.ask === "use_mcp_server" && !message.partial && message.text) {
				requestTypes.push(JSON.parse(message.text).type)
			}

			if (message.type === "say" && message.say === "mcp_server_response") {
				responses.push(message.text ?? "")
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
			// The hub has connected once it has listed tools, resources and templates.
			await waitFor(
				async () =>
					(await readWireLog(wireLog)).some(
						(record) => record.message?.method === "resources/templates/list",
					),
				{ timeout: 30_000 },
			)
			await sleep(1000)

			await api.startNewTask({
				configuration: {
					mode: "ask",
					autoApprovalEnabled: true,
					alwaysAllowMcp: true,
					mcpEnabled: true,
				},
				text: `Use the MCP server named "fixture". First call its "echo" tool with the argument "text" set to exactly "${nonce}". Then read its resource "fixture://greeting". Then use attempt_completion and quote both results.`,
			})

			await waitFor(() => attemptCompletionCalled, { timeout: 60_000 })

			assert.ok(requestTypes.includes("use_mcp_tool"), "The use_mcp_tool should have been requested")
			assert.ok(requestTypes.includes("access_mcp_resource"), "The resource should have been requested")
			assert.ok(
				responses.some((response) => response.includes(`echo: ${nonce}`)),
				`The echo result should contain the nonce. Got: ${JSON.stringify(responses)}`,
			)
			assert.ok(
				responses.some((response) => response.includes(RESOURCE_TEXT)),
				`The resource text should have been read. Got: ${JSON.stringify(responses)}`,
			)
			assert.strictEqual(errorOccurred, null, "No errors should have occurred")
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}
	}

	suiteSetup(async () => {
		logDir = await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-wire-"))

		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "The test run needs a workspace folder")
		configPath = path.join(workspaceDir, ".roo", "mcp.json")
	})

	suiteTeardown(async () => {
		await fs.rm(path.dirname(configPath), { recursive: true, force: true })
		await fs.rm(logDir, { recursive: true, force: true })
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		// Disconnect the server before the next test configures its own.
		await writeConfig({})
		await sleep(2000)
		httpServer?.kill()
		httpServer = undefined
	})

	test("Should use a modern stdio server over 2026-07-28", async function () {
		const wireLog = path.join(logDir, "stdio.jsonl")

		await writeConfig({
			fixture: {
				command: "node",
				args: [FIXTURE_SERVER, "--transport", "stdio", "--log", wireLog],
				alwaysAllow: ["echo"],
			},
		})

		await runTaskAgainstFixture(wireLog)

		const records = await readWireLog(wireLog)
		assertModernWire(records)

		const pidsFor = (method: string) =>
			records.filter((record) => record.message?.method === method).map((record) => record.pid)
		const sessionPids = pidsFor("tools/call")
		assert.ok(
			pidsFor("server/discover").some((pid) => !sessionPids.includes(pid)),
			"A sibling process should have been probed with server/discover",
		)
	})

	test("Should use a modern Streamable HTTP server over 2026-07-28", async function () {
		const wireLog = path.join(logDir, "http.jsonl")
		const url = await startHttpServer(wireLog)

		await writeConfig({ fixture: { type: "streamable-http", url, alwaysAllow: ["echo"] } })

		await runTaskAgainstFixture(wireLog)

		const records = await readWireLog(wireLog)
		assertModernWire(records)

		const posts = records.filter((record) => record.kind === "http")
		assert.deepStrictEqual([...new Set(posts.map((record) => record.method))], ["POST"])

		for (const { headers } of posts) {
			assert.strictEqual(headers!["mcp-protocol-version"], "2026-07-28")
			assert.ok(headers!["mcp-method"], "Every request should name its method")
			assert.ok(!headers!["mcp-session-id"], "There should be no session id")

			if (["tools/call", "resources/read"].includes(headers!["mcp-method"])) {
				assert.ok(headers!["mcp-name"], `${headers!["mcp-method"]} should send Mcp-Name`)
			}
		}

		assert.ok(!records.some((record) => record.responseHeaders?.["mcp-session-id"]), "No session id from server")
	})
})
