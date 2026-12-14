// Checks that each fixture server answers, without the extension or a model:
// each server/transport pair is started and sent its era's opening request.
//
//   node smoke.mjs

import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

const directory = mkdtempSync(join(tmpdir(), "roo-mcp-smoke-"))
const clientInfo = { name: "smoke", version: "1.0.0" }

const discover = {
	jsonrpc: "2.0",
	id: 1,
	method: "server/discover",
	params: {
		_meta: {
			"io.modelcontextprotocol/protocolVersion": "2026-07-28",
			"io.modelcontextprotocol/clientInfo": clientInfo,
			"io.modelcontextprotocol/clientCapabilities": {},
		},
	},
}

const initialize = {
	jsonrpc: "2.0",
	id: 1,
	method: "initialize",
	params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo },
}

function start(flavour, transport) {
	const log = join(directory, `${flavour}-${transport}.jsonl`)
	const file = fileURLToPath(new URL(`./${flavour}-server.mjs`, import.meta.url))
	const child = spawn(process.execPath, [file, "--transport", transport, "--log", log], {
		stdio: ["pipe", "pipe", "inherit"],
	})
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
	return { child, log, nextLine: async () => JSON.parse((await lines.next()).value) }
}

async function probeHttp(url, message) {
	const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" }

	if (message.method === "server/discover") {
		headers["mcp-protocol-version"] = "2026-07-28"
		headers["mcp-method"] = message.method
	}

	const response = await fetch(url, { method: "POST", headers, body: JSON.stringify(message) })
	return { status: response.status, body: await response.text() }
}

async function probeSse(url) {
	const stream = await fetch(url, { headers: { accept: "text/event-stream" } })
	const reader = stream.body.getReader()
	const read = async () => new TextDecoder().decode((await reader.read()).value)
	const endpoint = (await read()).match(/data: (.*)/)[1].trim()
	await fetch(new URL(endpoint, url), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(initialize),
	})
	const body = await read()
	await reader.cancel()
	return { status: stream.status, body }
}

const cases = [
	["modern", "stdio", discover],
	["modern", "http", discover],
	["legacy", "stdio", initialize],
	["legacy", "http", initialize],
	["legacy", "sse", initialize],
	// `legacy: "reject"` must turn the old handshake away.
	["modern", "stdio", initialize, "Unsupported protocol version"],
	["modern", "http", initialize, "Unsupported protocol version"],
]

let failed = false

for (const [flavour, transport, message, expected = "FIXTURE-INSTRUCTIONS"] of cases) {
	const server = start(flavour, transport)
	let answer

	try {
		if (transport === "stdio") {
			server.child.stdin.write(JSON.stringify(message) + "\n")
			answer = { body: JSON.stringify(await server.nextLine()) }
		} else {
			const { url } = await server.nextLine()
			answer = transport === "sse" ? await probeSse(url) : await probeHttp(url, message)
		}
	} catch (error) {
		answer = { body: String(error?.stack ?? error) }
	}

	server.child.kill("SIGTERM")
	await new Promise((resolve) => server.child.once("exit", resolve))

	const ok = answer.body.includes(expected)
	failed ||= !ok
	const logged = readFileSync(server.log, "utf8").trim().split("\n").length
	console.log(
		`${ok ? "ok  " : "FAIL"} ${flavour} ${transport} ${message.method} -> ${answer.status ?? "-"} (${logged} log records)`,
	)

	if (!ok) {
		console.log(answer.body)
	}
}

rmSync(directory, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
