// Shared by modern-server.mjs and legacy-server.mjs: the surface both servers
// expose, the JSONL wire log, and process lifetime handling.
import { appendFileSync } from "node:fs"

export const INSTRUCTIONS =
	"Fixture MCP server. Use the echo tool to repeat text, the slow tool to wait, and read fixture://greeting."

export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "FIXTURE-RESOURCE-7f3a9c: hello from the fixture resource"
export const TEMPLATE_URI = "fixture://items/{id}"
export const DEFAULT_SLOW_SECONDS = 10

export const ECHO_TOOL = {
	name: "echo",
	description: "Returns the given text.",
	inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}

export const SLOW_TOOL = {
	name: "slow",
	description: "Waits for the given number of seconds (default 10), then returns.",
	inputSchema: { type: "object", properties: { seconds: { type: "number" } } },
}

export const echoText = (text) => `echo: ${text}`

export function argValue(flag) {
	const index = process.argv.indexOf(flag)
	return index === -1 ? undefined : process.argv[index + 1]
}

export function createWireLog(server, transport) {
	const path = argValue("--wire-log") ?? process.env.MCP_WIRE_LOG

	// Synchronous appends so that records survive an abrupt exit.
	const log = (kind, fields = {}) => {
		if (path) {
			appendFileSync(
				path,
				JSON.stringify({ ts: Date.now(), pid: process.pid, server, transport, kind, ...fields }) + "\n",
			)
		}
	}

	log("start", { argv: process.argv.slice(2) })
	process.on("exit", (code) => log("exit", { code }))

	for (const signal of ["SIGINT", "SIGTERM"]) {
		process.on(signal, () => {
			log("signal", { signal })
			process.exit(0)
		})
	}

	return log
}

/** Logs every JSON-RPC message that arrives on stdin, and exits once stdin closes. */
export function tapStdin(log) {
	let buffer = ""

	process.stdin.on("data", (chunk) => {
		buffer += chunk.toString("utf8")
		const lines = buffer.split("\n")
		buffer = lines.pop()

		for (const line of lines) {
			if (!line.trim()) {
				continue
			}

			try {
				log("message", { message: JSON.parse(line) })
			} catch {
				log("unparsed", { line })
			}
		}
	})

	process.stdin.on("end", () => {
		log("stdin-end")
		// A running slow tool would otherwise keep the process alive.
		setTimeout(() => process.exit(0), 300)
	})
}

export function slow(log, seconds = DEFAULT_SLOW_SECONDS, signal) {
	log("tool-start", { tool: "slow", seconds })

	return new Promise((resolve) => {
		const timer = setTimeout(() => {
			log("tool-end", { tool: "slow" })
			resolve(`slept ${seconds} seconds`)
		}, seconds * 1000)

		signal?.addEventListener(
			"abort",
			() => {
				clearTimeout(timer)
				log("tool-aborted", { tool: "slow" })
				resolve("aborted")
			},
			{ once: true },
		)
	})
}

export async function readBody(req) {
	const chunks = []

	for await (const chunk of req) {
		chunks.push(chunk)
	}

	return Buffer.concat(chunks).toString("utf8")
}

export function parseJson(text) {
	try {
		return text ? JSON.parse(text) : undefined
	} catch {
		return undefined
	}
}

/** Records an HTTP request, its response status, and whether the client hung up before the response ended. */
export function logHttp(log, req, res, message) {
	log("http", { method: req.method, url: req.url, headers: req.headers, message })
	const rpc = { rpcMethod: message?.method, rpcId: message?.id }

	res.on("close", () => {
		if (!res.writableFinished) {
			log("client-closed", rpc)
		}
		log("http-response", { method: req.method, status: res.headersSent ? res.statusCode : null, ...rpc })
	})
}

/** Binds port 0 on loopback and prints the chosen port as one JSON line on stdout. */
export function listen(httpServer, path, log) {
	// Lets a parent that holds our stdin open take the server down with it.
	if (process.env.MCP_EXIT_ON_STDIN_END === "1") {
		process.stdin.on("end", () => process.exit(0))
		process.stdin.resume()
	}

	httpServer.listen(0, "127.0.0.1", () => {
		const { port } = httpServer.address()
		log("listening", { port })
		process.stdout.write(JSON.stringify({ port, url: `http://127.0.0.1:${port}${path}` }) + "\n")
	})
}
