// JSONL wire log shared by both fixture servers. One record per line:
//   { ts, pid, server, event, ... }
// events: start, exit, http, http-response, message, client-closed.
// Appends are synchronous so records survive an abrupt exit.

import { appendFileSync } from "node:fs"
import { PassThrough } from "node:stream"
import { StringDecoder } from "node:string_decoder"

export function parseArgs(argv = process.argv.slice(2)) {
	const args = {}

	for (let i = 0; i < argv.length; i++) {
		if (argv[i].startsWith("--")) {
			args[argv[i].slice(2)] = argv[i + 1]
			i++
		}
	}

	return args
}

export function createWireLog(server) {
	const args = parseArgs()
	const path = args.log ?? process.env.MCP_WIRE_LOG
	const transport = args.transport ?? "stdio"

	if (!path) {
		process.stderr.write("A wire log path is required: --log <file> or MCP_WIRE_LOG\n")
		process.exit(2)
	}

	const log = (event, data = {}) =>
		appendFileSync(path, JSON.stringify({ ts: Date.now(), pid: process.pid, server, event, ...data }) + "\n")

	log("start", { transport, argv: process.argv.slice(2) })
	process.on("exit", (code) => log("exit", { code }))

	for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
		process.on(signal, () => {
			log("signal", { signal })
			process.exit(0)
		})
	}

	return { log, args, transport }
}

export function parseBody(text) {
	if (!text) return undefined

	try {
		return JSON.parse(text)
	} catch {
		return text
	}
}

/** Returns a stdin stand-in that records every inbound line, and exits when stdin closes. */
export function tapStdin(log) {
	const tapped = new PassThrough()
	const decoder = new StringDecoder("utf8")
	let buffer = ""

	process.stdin.on("data", (chunk) => {
		buffer += decoder.write(chunk)
		let newline

		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline).trim()
			buffer = buffer.slice(newline + 1)

			if (line) log("message", { transport: "stdio", message: parseBody(line) })
		}
	})

	process.stdin.on("end", () => setTimeout(() => process.exit(0), 100))
	process.stdin.pipe(tapped)
	return tapped
}

export async function readRequestBody(req) {
	const chunks = []

	for await (const chunk of req) chunks.push(chunk)

	return Buffer.concat(chunks).toString("utf8")
}

/** Records one HTTP request, its response status and headers, and an early close by the client. */
export function logHttp(log, req, res, message) {
	const request = { method: req.method, url: req.url }
	log("http", { ...request, headers: req.headers, message })

	res.on("close", () => {
		log("http-response", {
			...request,
			rpcMethod: message?.method,
			status: res.statusCode,
			headers: res.getHeaders(),
		})

		if (!res.writableFinished) {
			log("client-closed", { ...request, rpcMethod: message?.method, rpcId: message?.id })
		}
	})
}

/** Listens on an ephemeral loopback port and prints it as the first stdout line. */
export function listen(server, log) {
	server.listen(0, "127.0.0.1", () => {
		const { port } = server.address()
		log("listening", { port })
		process.stdout.write(JSON.stringify({ port }) + "\n")
	})
}
