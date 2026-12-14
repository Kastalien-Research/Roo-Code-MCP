// Surface, wire log and process plumbing shared by the legacy and modern MCP fixture servers.
//
// Both servers accept:
//   --transport stdio|http|sse   (default stdio; sse is legacy only)
//   --wire-log <path>            (or MCP_WIRE_LOG) JSONL log of everything that arrives
// HTTP and SSE servers bind port 0 on 127.0.0.1 and print `LISTENING <url>` on stdout.
// Unknown arguments are ignored, so a test can change `args` to force a reconnect.

import { appendFileSync } from "node:fs"
import { createServer } from "node:http"
import { PassThrough } from "node:stream"

export const INSTRUCTIONS = "Fixture MCP server. Use echo to repeat text and slow to wait."
export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "fixture-resource-text-7f3a9c"
export const RESOURCE_TEMPLATE = "fixture://item/{id}"
export const SLOW_MS = Number(process.env.MCP_SLOW_MS ?? 10_000)

export const TOOLS = {
	echo: {
		description: "Echo the given text back.",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	},
	slow: {
		description: `Wait ${SLOW_MS / 1000} seconds, then answer.`,
		inputSchema: { type: "object", properties: {} },
	},
}

export async function callTool(name, args) {
	if (name === "echo") {
		return { content: [{ type: "text", text: `echo: ${args?.text}` }] }
	}

	if (name === "slow") {
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS))
		return { content: [{ type: "text", text: "slow done" }] }
	}

	return { content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true }
}

const argValue = (name) => {
	const index = process.argv.indexOf(name)
	return index === -1 ? undefined : process.argv[index + 1]
}

export const TRANSPORT = argValue("--transport") ?? "stdio"

export function createWireLog(server) {
	const file = argValue("--wire-log") ?? process.env.MCP_WIRE_LOG

	const log = (event, data = {}) => {
		if (file) {
			const entry = { ts: Date.now(), pid: process.pid, server, transport: TRANSPORT, event, ...data }
			appendFileSync(file, JSON.stringify(entry) + "\n")
		}
	}

	log("process_start", { argv: process.argv.slice(2) })
	process.on("exit", () => log("process_exit"))
	process.on("SIGTERM", () => process.exit(0))
	process.on("SIGINT", () => process.exit(0))

	return log
}

/** A copy of process.stdin that logs every inbound JSON-RPC line. */
export function loggedStdin(log) {
	const input = new PassThrough()
	let buffer = ""

	process.stdin.on("data", (chunk) => {
		buffer += chunk.toString("utf8")
		const lines = buffer.split("\n")
		buffer = lines.pop()

		for (const line of lines.filter((value) => value.trim())) {
			log("message", { message: parseJson(line) })
		}
	})

	process.stdin.pipe(input)
	return input
}

function parseJson(text) {
	try {
		return JSON.parse(text)
	} catch {
		return { unparsed: text }
	}
}

async function readBody(req) {
	const chunks = []

	for await (const chunk of req) {
		chunks.push(chunk)
	}

	return Buffer.concat(chunks).toString("utf8")
}

/**
 * HTTP server on an ephemeral port that logs method, headers, every JSON-RPC message
 * and any response the client closed before it was finished.
 */
export function listen(log, path, handle) {
	const server = createServer(async (req, res) => {
		try {
			const text = await readBody(req)
			const body = text ? parseJson(text) : undefined
			log("http_request", { method: req.method, url: req.url, headers: req.headers })
			const messages = body === undefined ? [] : [body].flat()

			for (const message of messages) {
				log("message", { message, method: req.method, headers: req.headers })
			}

			res.on("close", () => {
				if (!res.writableFinished) {
					log("http_client_closed", {
						method: req.method,
						requests: messages.map(({ id, method }) => ({ id, method })),
					})
				}
			})

			await handle(req, res, body, text)
		} catch (error) {
			log("server_error", { error: String(error?.stack ?? error) })

			if (!res.headersSent) {
				res.writeHead(500)
			}

			res.end()
		}
	})

	server.listen(0, "127.0.0.1", () => {
		process.stdout.write(`LISTENING http://127.0.0.1:${server.address().port}${path}\n`)
	})
}
