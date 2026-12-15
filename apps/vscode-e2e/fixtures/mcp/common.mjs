// Shared surface and wire logging for the MCP fixture servers.
//
// Usage: node <server>.mjs <transport> [--log <path>] [--slow-ms <ms>] [--label <text>]
// The log path, slow time and label can also come from MCP_WIRE_LOG, MCP_SLOW_MS and
// MCP_LABEL. HTTP and SSE servers bind port 0 and print `LISTENING <port>` on stdout.

import { appendFileSync } from "node:fs"
import { setTimeout as delay } from "node:timers/promises"
import { parseArgs } from "node:util"

export const INSTRUCTIONS = "Fixture server instructions: use the echo tool to repeat a piece of text."
export const RESOURCE_URI = "fixture://status"
export const RESOURCE_TEXT =
	"The fixture status is OK (marker 7f3a9c). This sentence is the whole content of the resource."
export const TEMPLATE_URI = "fixture://greeting/{name}"
export const SLOW_DONE_TEXT = "slow-tool-finished"

export const ECHO_TOOL = {
	name: "echo",
	description: "Echo the given text back.",
	inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}

export const SLOW_TOOL = {
	name: "slow",
	description: "Wait for a while, then return.",
	inputSchema: { type: "object", properties: {} },
}

export const RESOURCE = { uri: RESOURCE_URI, name: "status", mimeType: "text/plain" }
export const RESOURCE_TEMPLATE = { uriTemplate: TEMPLATE_URI, name: "greeting", mimeType: "text/plain" }

export function parseFixtureArgs(era) {
	const { values, positionals } = parseArgs({
		allowPositionals: true,
		options: { log: { type: "string" }, "slow-ms": { type: "string" }, label: { type: "string" } },
	})

	const options = {
		era,
		transport: positionals[0] ?? "stdio",
		logPath: values.log ?? process.env.MCP_WIRE_LOG,
		slowMs: Number(values["slow-ms"] ?? process.env.MCP_SLOW_MS ?? 10_000),
		label: values.label ?? process.env.MCP_LABEL ?? "v1",
	}

	options.log = (event, data = {}) => {
		if (!options.logPath) {
			return
		}

		const entry = { t: Date.now(), pid: process.pid, era, transport: options.transport, event, ...data }
		appendFileSync(options.logPath, JSON.stringify(entry) + "\n")
	}

	options.log("start", { argv: process.argv.slice(2) })
	process.on("exit", (code) => options.log("exit", { code }))

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			options.log("signal", { signal })
			process.exit(0)
		})
	}

	return options
}

export const echoText = (options, text) => `echo[${options.label}]: ${text}`

export async function runSlow(options, signal) {
	await delay(options.slowMs, undefined, { signal })
	return SLOW_DONE_TEXT
}

/** Log every newline-delimited JSON-RPC message arriving on stdin, without consuming it. */
export function logStdin(options) {
	let buffer = ""
	const emit = process.stdin.emit.bind(process.stdin)

	process.stdin.emit = (event, ...args) => {
		if (event === "data") {
			buffer += args[0].toString("utf8")
			const lines = buffer.split("\n")
			buffer = lines.pop()

			for (const line of lines.filter((line) => line.trim())) {
				logMessages(options, line)
			}
		} else if (event === "end") {
			options.log("stdin-end")
		}

		return emit(event, ...args)
	}
}

function logMessages(options, text) {
	let parsed

	try {
		parsed = JSON.parse(text)
	} catch {
		options.log("unparseable", { text })
		return undefined
	}

	for (const message of Array.isArray(parsed) ? parsed : [parsed]) {
		options.log("message", { message })
	}

	return parsed
}

/**
 * Log an inbound HTTP request (method, headers, JSON-RPC messages) and how its
 * response ended. Returns the raw and parsed body.
 */
export async function logHttp(options, req, res) {
	const startedAt = Date.now()
	const chunks = []

	for await (const chunk of req) {
		chunks.push(chunk)
	}

	const raw = Buffer.concat(chunks).toString("utf8")
	options.log("http", { method: req.method, url: req.url, headers: req.headers })
	const body = raw ? logMessages(options, raw) : undefined

	res.on("close", () => {
		options.log("http-response", {
			method: req.method,
			url: req.url,
			status: res.statusCode,
			// false means the client closed the response before the server finished it.
			finished: res.writableFinished,
			rpcMethod: body?.method,
			rpcId: body?.id,
			ms: Date.now() - startedAt,
		})
	})

	return { raw, body }
}

export function listen(options, server) {
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address()
		options.log("listening", { port })
		process.stdout.write(`LISTENING ${port}\n`)
	})
}
