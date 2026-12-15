/**
 * The surface both fixture servers expose, plus the wire log they write.
 *
 * Every server takes `--transport <stdio|http|sse> --log <wire.jsonl> [--marker <text>]`.
 * Unknown arguments are ignored, so a config edit can change `args` freely.
 */
import { appendFileSync } from "node:fs"

export const SERVER_INFO = { name: "roo-mcp-fixture", version: "1.0.0" }

export const INSTRUCTIONS = "Roo MCP fixture server. Use echo to repeat text and slow to wait ten seconds."

export const SLOW_MS = 10_000

export const TOOLS = [
	{
		name: "echo",
		description: "Return the given text, prefixed with 'echo: '.",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	},
	{
		name: "slow",
		description: "Wait ten seconds, then answer.",
		inputSchema: { type: "object", properties: {} },
	},
]

export const RESOURCE = {
	uri: "fixture://marker",
	name: "marker",
	description: "A fixed marker string.",
	mimeType: "text/plain",
}

export const RESOURCE_TEMPLATE = {
	uriTemplate: "fixture://items/{id}",
	name: "item",
	description: "An item by id.",
	mimeType: "text/plain",
}

const arg = (name, fallback) => {
	const index = process.argv.indexOf(`--${name}`)
	return index === -1 ? fallback : process.argv[index + 1]
}

export const options = {
	transport: arg("transport", "stdio"),
	log: arg("log", process.env.MCP_WIRE_LOG),
	marker: arg("marker", "roo-fixture-marker"),
}

export const resourceText = () => options.marker

export async function callTool(name, args) {
	if (name === "slow") {
		await new Promise((resolve) => setTimeout(resolve, SLOW_MS))
		return { content: [{ type: "text", text: "slow: finished" }] }
	}

	return { content: [{ type: "text", text: `echo: ${args?.text}` }] }
}

/** Append one JSONL record, tagged with this process's id. */
export function wireLog(kind, data = {}) {
	if (!options.log) return
	appendFileSync(options.log, JSON.stringify({ ts: Date.now(), pid: process.pid, kind, ...data }) + "\n")
}

/** Log process start and every way this process can be asked to leave. */
export function logLifecycle() {
	wireLog("start", { transport: options.transport, argv: process.argv.slice(2) })
	process.on("exit", (code) => wireLog("exit", { code }))

	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
		process.on(signal, () => {
			wireLog("signal", { signal })
			process.exit(0)
		})
	}
}

/**
 * Log every inbound message of a stdio transport. The SDK assigns `onmessage`
 * when it connects, so wrap whatever it assigns.
 */
export function tapTransport(transport) {
	let handler

	Object.defineProperty(transport, "onmessage", {
		configurable: true,
		get: () => handler,
		set: (fn) => {
			handler =
				fn &&
				((message, extra) => {
					wireLog("message", { message })
					fn(message, extra)
				})
		},
	})

	return transport
}

export async function readBody(req) {
	const chunks = []
	for await (const chunk of req) chunks.push(chunk)
	const text = Buffer.concat(chunks).toString("utf8")

	try {
		return { text, json: text ? JSON.parse(text) : undefined }
	} catch {
		return { text, json: undefined }
	}
}

/** Log an HTTP exchange: the request now, and the status / early client close later. */
export function logHttp(req, res, body) {
	wireLog("http", { method: req.method, url: req.url, headers: req.headers, body })

	res.on("close", () => {
		wireLog("http-closed", {
			method: req.method,
			url: req.url,
			rpcMethod: body?.method,
			rpcId: body?.id,
			status: res.headersSent ? res.statusCode : null,
			finished: res.writableFinished,
		})
	})
}

/** Bind an ephemeral port and report it on stdout as one JSON line. */
export function listen(server) {
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address()
		wireLog("listening", { port })
		process.stdout.write(JSON.stringify({ port }) + "\n")
	})
}
