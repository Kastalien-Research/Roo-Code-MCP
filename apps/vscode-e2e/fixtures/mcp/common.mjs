// Shared pieces of the fixture MCP servers: the surface both expose, the JSONL
// wire log, and the stdio / HTTP plumbing that records inbound traffic.

import { appendFileSync } from "node:fs"
import { createServer } from "node:http"
import { PassThrough } from "node:stream"
import { parseArgs } from "node:util"

export const INSTRUCTIONS = "Roo MCP fixture server. Marker: FIXTURE-INSTRUCTIONS-7f3a."
export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "FIXTURE-RESOURCE-TEXT-b41c hello from the fixture resource"
export const TEMPLATE_URI = "fixture://items/{id}"

export const ECHO_TOOL = {
	name: "echo",
	description: "Returns the given message.",
	inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
}

export const SLOW_TOOL = {
	name: "slow",
	description: "Sleeps for the given number of seconds (default 10), then returns.",
	inputSchema: { type: "object", properties: { seconds: { type: "number" } } },
}

// Lenient, because the runner imports the surface constants from this module.
const { values } = parseArgs({
	strict: false,
	options: {
		transport: { type: "string", default: "stdio" },
		log: { type: "string" },
		// Ignored by the server; lets a config edit change `args`.
		tag: { type: "string", default: "" },
	},
})

export const options = { ...values, log: values.log ?? process.env.MCP_WIRE_LOG }

let flavour = "unknown"

export function wire(kind, data = {}) {
	if (!options.log) {
		return
	}

	const record = {
		ts: Date.now(),
		pid: process.pid,
		server: flavour,
		transport: options.transport,
		kind,
		...data,
	}
	appendFileSync(options.log, JSON.stringify(record) + "\n")
}

export function startProcessLog(serverFlavour) {
	flavour = serverFlavour
	wire("process-start", { argv: process.argv.slice(2), tag: options.tag })
	process.on("exit", (code) => wire("process-exit", { code }))

	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
		process.on(signal, () => {
			wire("signal", { signal })
			process.exit(0)
		})
	}
}

/** Runs the `slow` tool; returns early when the request is aborted. */
export async function slow(args, signal) {
	const seconds = Number(args?.seconds ?? 10)
	const startedAt = Date.now()
	wire("tool-start", { tool: "slow", seconds })

	await new Promise((resolve) => {
		const timer = setTimeout(resolve, seconds * 1000)
		signal?.addEventListener("abort", () => {
			clearTimeout(timer)
			resolve()
		})
	})

	wire("tool-end", { tool: "slow", aborted: signal?.aborted ?? false, elapsedMs: Date.now() - startedAt })
	return { content: [{ type: "text", text: `slept ${seconds} seconds` }] }
}

/**
 * Returns a copy of process.stdin that logs every inbound JSON-RPC line before
 * handing it to the SDK's stdio transport.
 */
export function tappedStdin() {
	const tap = new PassThrough()
	let buffered = ""

	process.stdin.on("data", (chunk) => {
		buffered += chunk.toString("utf8")
		let newline

		while ((newline = buffered.indexOf("\n")) !== -1) {
			const line = buffered.slice(0, newline).trim()
			buffered = buffered.slice(newline + 1)

			if (!line) {
				continue
			}

			try {
				wire("in", { message: JSON.parse(line) })
			} catch {
				wire("in-unparsed", { line })
			}
		}

		tap.write(chunk)
	})

	process.stdin.on("end", () => {
		wire("stdin-end")
		tap.end()
		// A pre-2026 server does not necessarily exit on EOF by itself.
		setTimeout(() => process.exit(0), 500).unref()
	})

	return tap
}

async function readBody(req) {
	const chunks = []

	for await (const chunk of req) {
		chunks.push(chunk)
	}

	const text = Buffer.concat(chunks).toString("utf8")

	if (!text) {
		return undefined
	}

	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

/**
 * HTTP server on an ephemeral port. Logs method, URL, headers, body and how the
 * response ended, then calls `handler(req, res, parsedBody)`. Prints
 * `{"port":N,"url":...}` on stdout once listening.
 */
export function listen(path, handler) {
	const server = createServer(async (req, res) => {
		const startedAt = Date.now()
		const body = await readBody(req)
		wire("http", { method: req.method, url: req.url, headers: req.headers, body })

		const messages = Array.isArray(body) ? body : [body]

		for (const message of messages) {
			if (message && typeof message === "object") {
				wire("in", { message })
			}
		}

		res.on("close", () => {
			wire("http-close", {
				method: req.method,
				url: req.url,
				rpcMethod: body?.method,
				status: res.headersSent ? res.statusCode : undefined,
				// false: the connection went away before the server finished answering.
				completed: res.writableFinished,
				elapsedMs: Date.now() - startedAt,
			})
		})

		try {
			await handler(req, res, body)
		} catch (error) {
			wire("server-error", { error: String(error?.stack ?? error) })

			if (!res.headersSent) {
				res.writeHead(500).end()
			}
		}
	})

	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address()
		const url = `http://127.0.0.1:${port}${path}`
		wire("listening", { port, url })
		process.stdout.write(JSON.stringify({ port, url }) + "\n")
	})

	return server
}
