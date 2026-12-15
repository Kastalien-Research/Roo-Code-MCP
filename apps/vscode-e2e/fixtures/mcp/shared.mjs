// Shared by modern-server.mjs and legacy-server.mjs: the surface both expose,
// the command line, and the JSONL wire log.
import { appendFileSync } from "node:fs"
import { parseArgs } from "node:util"

export const SERVER_INFO = { name: "roo-mcp-fixture", version: "1.0.0" }
export const INSTRUCTIONS = "Fixture server for Roo Code MCP verification. The instructions codeword is HERON."

export const TOOLS = {
	echo: {
		description: "Return the given text unchanged, prefixed with 'echo: '.",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	},
	slow: {
		description: "Wait for a long time (about 10 seconds by default) before answering.",
		inputSchema: { type: "object", properties: {} },
	},
}

export const RESOURCE = { name: "greeting", uri: "fixture://greeting", mimeType: "text/plain" }
export const RESOURCE_TEXT = "Fixture resource: the grey heron stands in the shallow water."
export const RESOURCE_TEMPLATE = { name: "item", uriTemplate: "fixture://item/{id}", mimeType: "text/plain" }
export const itemText = (id) => `Fixture item ${id}`

/**
 * Options come from argv, with environment variables as the fallback:
 *   --log <file>       MCP_WIRE_LOG       JSONL wire log (required)
 *   --transport <t>    MCP_TRANSPORT      stdio (default) | http | sse (legacy only)
 *   --slow-ms <n>      MCP_SLOW_MS        how long `slow` sleeps (default 10000)
 *   --tag <string>                        free text recorded in the start entry
 */
export function parseOptions() {
	const { values } = parseArgs({
		options: {
			log: { type: "string" },
			transport: { type: "string" },
			"slow-ms": { type: "string" },
			tag: { type: "string" },
		},
	})

	const logPath = values.log ?? process.env.MCP_WIRE_LOG

	if (!logPath) {
		console.error("fixture: pass --log <file> or set MCP_WIRE_LOG")
		process.exit(64)
	}

	return {
		logPath,
		transport: values.transport ?? process.env.MCP_TRANSPORT ?? "stdio",
		slowMs: Number(values["slow-ms"] ?? process.env.MCP_SLOW_MS ?? 10_000),
		tag: values.tag ?? "",
	}
}

export function createWireLog(logPath) {
	// Synchronous appends so that nothing is lost when the process is killed.
	return (event, data = {}) =>
		appendFileSync(logPath, JSON.stringify({ ts: Date.now(), pid: process.pid, event, ...data }) + "\n")
}

export function logLifecycle(log, info) {
	log("start", info)
	process.on("exit", (code) => log("exit", { code }))

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			log("signal", { signal })
			process.exit(0)
		})
	}
}

const parseMessage = (text) => {
	try {
		return { message: JSON.parse(text) }
	} catch {
		return { raw: text }
	}
}

/**
 * Log every line arriving on stdin, independently of the SDK, so that messages
 * the SDK rejects or ignores are recorded too. Call in the same tick as the SDK
 * transport is started so that neither listener misses a chunk.
 */
export function tapStdin(log) {
	let buffer = ""

	process.stdin.on("data", (chunk) => {
		buffer += chunk.toString("utf8")
		let newline

		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline).trim()
			buffer = buffer.slice(newline + 1)

			if (line) {
				log("in", parseMessage(line))
			}
		}
	})

	process.stdin.on("end", () => log("stdin-end"))
}

/**
 * Log an HTTP request (method, URL, headers, body) and, when its response is
 * done with, whether the server finished it or the client went away first.
 * Returns the parsed body: the stream is consumed, so hand it to the SDK.
 */
export async function logHttpRequest(log, req, res) {
	const chunks = []

	for await (const chunk of req) {
		chunks.push(chunk)
	}

	const text = Buffer.concat(chunks).toString("utf8")
	const { message, raw } = text ? parseMessage(text) : {}
	const request = { method: req.method, url: req.url }

	log("http", { ...request, headers: req.headers, ...(raw !== undefined && { raw }) })

	for (const entry of Array.isArray(message) ? message : message ? [message] : []) {
		log("in", { message: entry, http: { ...request, headers: req.headers } })
	}

	res.on("close", () =>
		log("http-close", {
			...request,
			status: res.statusCode,
			completed: res.writableFinished,
			rpcMethod: message?.method,
			rpcId: message?.id,
		}),
	)

	return message
}

/** Listen on a port chosen by the OS and report it as one JSON line on stdout. */
export function listen(log, httpServer, path) {
	httpServer.listen(0, "127.0.0.1", () => {
		const { port } = httpServer.address()
		const url = `http://127.0.0.1:${port}${path}`
		log("listening", { port, url })
		process.stdout.write(JSON.stringify({ event: "listening", port, url }) + "\n")
	})
}
