/**
 * Process plumbing shared by both fixture servers: options, the JSONL wire log,
 * the stdio tap and the HTTP listener.
 *
 * Options (argument, or environment variable):
 *   --transport stdio|http|sse   (MCP_TRANSPORT, default stdio)
 *   --log <file>                 (MCP_WIRE_LOG)
 *   --slow-ms <n>                (MCP_SLOW_MS, default 10000)
 *   --port-file <file>           (MCP_PORT_FILE, HTTP and SSE only)
 * Unknown arguments are ignored and recorded in the "start" record.
 */

import { appendFileSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import { PassThrough } from "node:stream"

function option(flag, envName, fallback) {
	const index = process.argv.indexOf(flag)
	return index === -1 ? (process.env[envName] ?? fallback) : process.argv[index + 1]
}

export function createHarness(era) {
	const transport = option("--transport", "MCP_TRANSPORT", "stdio")
	const logPath = option("--log", "MCP_WIRE_LOG")
	const slowMs = Number(option("--slow-ms", "MCP_SLOW_MS", "10000"))
	const portFile = option("--port-file", "MCP_PORT_FILE")

	// Synchronous appends: several processes share one log and may exit at any moment.
	const log = (record) => {
		if (logPath) {
			const line = JSON.stringify({ ts: Date.now(), pid: process.pid, era, transport, ...record })
			appendFileSync(logPath, line + "\n")
		}
	}

	const logMessages = (payload, extra = {}) => {
		for (const message of Array.isArray(payload) ? payload : [payload]) {
			log({ kind: "message", message, ...extra })
		}
	}

	log({ kind: "event", event: "start", argv: process.argv.slice(2) })
	process.on("exit", (code) => log({ kind: "event", event: "exit", code }))

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			log({ kind: "event", event: "signal", signal })
			process.exit(0)
		})
	}

	/** Returns the stdin stream to hand to the SDK; every inbound line is logged first. */
	const tapStdin = () => {
		const input = new PassThrough()
		let buffered = ""

		process.stdin.on("data", (chunk) => {
			const lines = (buffered + chunk.toString("utf8")).split("\n")
			buffered = lines.pop()

			for (const line of lines.filter((l) => l.trim())) {
				try {
					logMessages(JSON.parse(line))
				} catch {
					log({ kind: "event", event: "unparsable-input", line })
				}
			}

			input.write(chunk)
		})

		process.stdin.on("end", () => {
			log({ kind: "event", event: "stdin-end" })
			input.end()
			// Give replies already in flight a moment to flush.
			setTimeout(() => process.exit(0), 100)
		})

		return input
	}

	let requestCounter = 0

	/**
	 * Listens on an ephemeral port. `route(req, res, body, parsedBody)` handles each
	 * request after it has been logged. The port is printed as one JSON line.
	 */
	const listen = (path, route) => {
		const server = createServer(async (req, res) => {
			const request = ++requestCounter
			const chunks = []

			for await (const chunk of req) {
				chunks.push(chunk)
			}

			const body = Buffer.concat(chunks)
			let parsedBody

			if (body.length) {
				try {
					parsedBody = JSON.parse(body.toString("utf8"))
				} catch {
					parsedBody = undefined
				}
			}

			log({ kind: "http", request, method: req.method, url: req.url, headers: req.headers })

			if (parsedBody !== undefined) {
				logMessages(parsedBody, { request })
			}

			res.on("close", () => {
				log({
					kind: "http-close",
					request,
					status: res.statusCode,
					responseHeaders: res.getHeaders(),
					// True when the client went away before the response was complete.
					aborted: !res.writableFinished,
				})
			})

			try {
				await route(req, res, body, parsedBody)
			} catch (error) {
				log({ kind: "event", event: "server-error", request, error: String(error?.stack ?? error) })

				if (!res.headersSent) {
					res.writeHead(500).end()
				}
			}
		})

		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address()
			const info = { port, url: `http://127.0.0.1:${port}${path}`, pid: process.pid }

			if (portFile) {
				writeFileSync(portFile, JSON.stringify(info))
			}

			log({ kind: "event", event: "listening", port })
			process.stdout.write(JSON.stringify(info) + "\n")
		})
	}

	return { transport, slowMs, log, tapStdin, listen }
}
