import * as assert from "assert"
import { spawn, type ChildProcess } from "child_process"
import * as fs from "fs/promises"
import * as path from "path"
import * as os from "os"
import * as vscode from "vscode"

import { RooCodeEventName, type ClineMessage } from "@roo-code/types"

import { waitFor, sleep } from "../utils"
import { setDefaultSuiteTimeout } from "../test-utils"

type Check = { name: string; ok: boolean; detail: string }
type WireContext = { nonce: string; uri: string; phase: string }
type WireEvent = { event: string; error?: string; message?: { method?: string } }

// "baseline" is the unmigrated client, which sends no `server/discover` probe.
const phase = process.env.MCP_E2E_PHASE ?? "after"

// out/suite/tools -> apps/vscode-e2e/fixtures/mcp
const fixtures = path.resolve(__dirname, "../../../fixtures/mcp")

/* eslint-disable @typescript-eslint/no-require-imports */
const surface: {
	RESOURCE_URI: string
	echoText: (message: string) => string
	resourceText: (token: string) => string
} = require(path.join(fixtures, "surface.cjs"))
const wire: {
	readJsonl: (file: string) => WireEvent[]
	legacyStdioChecks: (events: WireEvent[], context: WireContext) => Check[]
	legacyHttpChecks: (events: WireEvent[], context: WireContext) => Check[]
	legacySseChecks: (events: WireEvent[], context: WireContext) => Check[]
} = require(path.join(fixtures, "wire-checks.cjs"))
/* eslint-enable @typescript-eslint/no-require-imports */

suite("Roo Code use_mcp_tool with pre-2026 servers", function () {
	setDefaultSuiteTimeout(this)

	const token = `token-${Date.now()}`
	let logDir: string
	let rooDir: string
	const httpServers: ChildProcess[] = []

	const logFor = (server: string) => path.join(logDir, `${server}.wire.jsonl`)

	const isListed = (server: string) =>
		wire.readJsonl(logFor(server)).some((event) => event.message?.method === "resources/templates/list")

	/** Fails fast, with what the server saw, when the client never got through its startup listing. */
	const assertConnected = (server: string) => {
		const events = wire.readJsonl(logFor(server))
		const seen = events.flatMap((event) => (event.message?.method ? [event.message.method] : []))
		const errors = events.flatMap((event) => (event.event === "server-error" ? [event.error] : []))

		assert.ok(
			isListed(server),
			`MCP connection to "${server}" failed. Server received: ${seen.join(", ") || "nothing"}. Server errors: ${errors[0] ?? "none logged"}. Wire log: ${logFor(server)}`,
		)
	}

	suiteSetup(async () => {
		// MCP_EVIDENCE_DIR keeps the wire logs after the run.
		const evidence = process.env.MCP_EVIDENCE_DIR
		logDir = evidence
			? path.join(evidence, `e2e-legacy-${Date.now()}`)
			: await fs.mkdtemp(path.join(os.tmpdir(), "roo-test-mcp-wire-"))
		await fs.mkdir(logDir, { recursive: true })

		const workspaceDir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
		assert.ok(workspaceDir, "The test run should have a workspace folder")
		rooDir = path.join(workspaceDir, ".roo")
		await fs.mkdir(rooDir, { recursive: true })

		const server = path.join(fixtures, "legacy-server.mjs")
		const args = (transport: string, name: string) => [
			server,
			"--transport",
			transport,
			"--log",
			logFor(name),
			"--token",
			token,
		]

		const serve = async (transport: string, name: string) => {
			const child = spawn("node", args(transport, name), { stdio: ["ignore", "pipe", "inherit"] })
			httpServers.push(child)

			return new Promise<number>((resolve, reject) => {
				child.once("error", reject)
				child.once("exit", (code) => reject(new Error(`${name} fixture exited with ${code}`)))
				child.stdout!.once("data", (data) => resolve(JSON.parse(String(data)).port))
			})
		}

		const httpPort = await serve("http", "legacy-http")
		const ssePort = await serve("sse", "legacy-sse")

		const config = JSON.stringify(
			{
				mcpServers: {
					"legacy-stdio": { command: "node", args: args("stdio", "legacy-stdio"), alwaysAllow: ["echo"] },
					"legacy-http": {
						type: "streamable-http",
						url: `http://127.0.0.1:${httpPort}/mcp`,
						alwaysAllow: ["echo"],
					},
					"legacy-sse": { type: "sse", url: `http://127.0.0.1:${ssePort}/sse`, alwaysAllow: ["echo"] },
				},
			},
			null,
			2,
		)

		const allListed = () => ["legacy-stdio", "legacy-http", "legacy-sse"].every(isListed)

		// Rewrite until the hub's file watcher has picked the config up and all three servers are listed.
		const configPath = path.join(rooDir, "mcp.json")

		for (let attempt = 0; attempt < 4 && !allListed(); attempt++) {
			await fs.writeFile(configPath, config + "\n".repeat(attempt))
			await waitFor(allListed, { timeout: 10_000 }).catch(() => {})
		}
	})

	suiteTeardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await fs.rm(rooDir, { recursive: true, force: true })
		httpServers.forEach((child) => child.kill())
	})

	teardown(async () => {
		try {
			await globalThis.api.cancelCurrentTask()
		} catch {
			// Task might not be running
		}

		await sleep(100)
	})

	const useServer = async (server: string, checks: (events: WireEvent[], context: WireContext) => Check[]) => {
		assertConnected(server)

		const api = globalThis.api
		const nonce = `nonce-${server}-${Date.now()}`
		const responses: string[] = []
		let completed = false

		const messageHandler = ({ message }: { message: ClineMessage }) => {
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
				text: `Use MCP for two steps, then finish. 1) Call the tool "echo" on the MCP server "${server}" with the arguments {"message": "${nonce}"}. "echo" is a tool, not a resource: call the MCP tool itself. 2) Read the resource "${surface.RESOURCE_URI}" from the MCP server "${server}". Then use attempt_completion to report both results verbatim.`,
			})

			await waitFor(() => completed, { timeout: 90_000 })

			assert.ok(
				responses.some((text) => text.includes(surface.echoText(nonce))),
				`echo should return the nonce. Got: ${responses.join(" | ")}`,
			)
			assert.ok(
				responses.some((text) => text.includes(surface.resourceText(token))),
				`The resource read should return the fixture text. Got: ${responses.join(" | ")}`,
			)

			const results = checks(wire.readJsonl(logFor(server)), { nonce, uri: surface.RESOURCE_URI, phase })
			const failed = results.filter((check) => !check.ok)
			assert.deepStrictEqual(failed, [], `Wire log checks failed (see ${logFor(server)})`)
		} finally {
			api.off(RooCodeEventName.Message, messageHandler)
		}
	}

	test("Should use a pre-2026 server over stdio", async function () {
		await useServer("legacy-stdio", wire.legacyStdioChecks)
	})

	test("Should use a pre-2026 server over Streamable HTTP", async function () {
		await useServer("legacy-http", wire.legacyHttpChecks)
	})

	test("Should use a pre-2026 server over SSE", async function () {
		await useServer("legacy-sse", wire.legacySseChecks)
	})
})
