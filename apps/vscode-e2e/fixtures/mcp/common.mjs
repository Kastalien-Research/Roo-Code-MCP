// Plumbing shared by the two fixture servers: arguments, the JSONL wire log, stdio and HTTP.

import fs from "node:fs"
import http from "node:http"
import { PassThrough } from "node:stream"
import { StringDecoder } from "node:string_decoder"

import surface from "./surface.cjs"

/**
 * --transport stdio|http|sse   (default stdio)
 * --log <path>                 wire log (or MCP_WIRE_LOG)
 * --token <text>               appended to the resource text
 * Any other argument is ignored (the config-edit cells add one to force a restart).
 */
export function parseArgs(argv = process.argv.slice(2)) {
	const value = (name) => {
		const index = argv.indexOf(name)
		return index >= 0 ? argv[index + 1] : undefined
	}

	const logPath = value("--log") ?? process.env.MCP_WIRE_LOG

	if (!logPath) {
		console.error("fixture: a wire log path is required (--log or MCP_WIRE_LOG)")
		process.exit(64)
	}

	return { transport: value("--transport") ?? "stdio", logPath, token: value("--token") ?? "default-token" }
}

/** Appends synchronously so nothing is lost when the client kills the process. */
export function createWireLog(logPath) {
	return (event, data = {}) =>
		fs.appendFileSync(logPath, JSON.stringify({ ts: Date.now(), pid: process.pid, event, ...data }) + "\n")
}

export function logLifecycle(log, info) {
	log("start", { argv: process.argv.slice(2), ...info })
	process.on("exit", (code) => log("exit", { code }))

	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
		process.on(signal, () => {
			log("signal", { signal })
			process.exit(0)
		})
	}
}

const parseOrRaw = (text) => {
	try {
		return JSON.parse(text)
	} catch {
		return { unparsed: text }
	}
}

/** process.stdin, with every inbound line logged before the SDK sees it. */
export function tappedStdin(log) {
	const input = new PassThrough()
	const decoder = new StringDecoder("utf8")
	let buffered = ""

	process.stdin.on("data", (chunk) => {
		buffered += decoder.write(chunk)
		const lines = buffered.split("\n")
		buffered = lines.pop()

		for (const line of lines) {
			if (line.trim()) {
				log("message", { message: parseOrRaw(line) })
			}
		}

		input.write(chunk)
	})

	process.stdin.on("end", () => {
		log("stdin-end")
		input.end()
	})

	return input
}

/**
 * An HTTP server on an OS-assigned port. Logs method, URL, headers, every inbound message and
 * how each response ended, then hands the request to `handle`. Prints {"port":N} on stdout.
 */
export function serveHttp(log, handle) {
	let nextHttpId = 0

	const server = http.createServer(async (req, res) => {
		const httpId = ++nextHttpId
		const startedAt = Date.now()
		log("http-request", { httpId, method: req.method, url: req.url, headers: req.headers })
		res.on("close", () =>
			log("http-close", {
				httpId,
				status: res.statusCode,
				// false means the client closed the stream before the response was complete.
				finished: res.writableFinished,
				elapsedMs: Date.now() - startedAt,
			}),
		)
		res.on("error", () => {})

		try {
			const chunks = []

			for await (const chunk of req) {
				chunks.push(chunk)
			}

			const text = Buffer.concat(chunks).toString("utf8")
			const body = text ? parseOrRaw(text) : undefined

			for (const message of [body].flat().filter(Boolean)) {
				log("message", { httpId, message })
			}

			await handle(req, res, body, text)
		} catch (error) {
			log("server-error", { httpId, error: String(error?.stack ?? error) })

			if (!res.headersSent) {
				res.writeHead(500)
			}

			res.end()
		}
	})

	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address()
		log("listening", { port })
		process.stdout.write(JSON.stringify({ port }) + "\n")
	})

	return server
}

/** The body of the `slow` tool. Stops early, and says so, when the request is cancelled. */
export function slow(log, signal) {
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer)
			log("tool-aborted", { name: "slow" })
			reject(new Error("slow was cancelled"))
		}
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort)
			log("tool-done", { name: "slow" })
			resolve("slow done")
		}, surface.SLOW_MS)

		if (signal?.aborted) {
			abort()
		} else {
			signal?.addEventListener("abort", abort, { once: true })
		}
	})
}
