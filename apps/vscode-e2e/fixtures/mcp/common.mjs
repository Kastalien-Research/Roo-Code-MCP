// Shared by modern-server.mjs and legacy-server.mjs: the fixture surface, the
// command line, the JSONL wire log and a few node:http helpers.
import fs from "node:fs"
import path from "node:path"
import { PassThrough } from "node:stream"
import { parseArgs } from "node:util"

export const INSTRUCTIONS = "FIXTURE-INSTRUCTIONS: use the echo tool to echo text and the slow tool to wait."
export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "FIXTURE-RESOURCE-TEXT: the quick brown fox reads MCP resources."
export const TEMPLATE_URI = "fixture://items/{id}"
export const DEFAULT_SLOW_SECONDS = 10

const { values } = parseArgs({
	options: {
		transport: { type: "string", default: "stdio" },
		log: { type: "string" },
		tag: { type: "string" },
		"port-file": { type: "string" },
	},
})

export const transportKind = values.transport
export const logPath = values.log ?? process.env.MCP_WIRE_LOG

export const echoText = (text) => (values.tag ? `echo[${values.tag}]: ${text}` : `echo: ${text}`)
export const slowText = (seconds) => `slow finished after ${seconds}s`
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** Appends one record to the wire log. Synchronous so nothing is lost when the client kills the process. */
export function wireLog(record) {
	if (!logPath) return
	fs.mkdirSync(path.dirname(logPath), { recursive: true })
	fs.appendFileSync(logPath, JSON.stringify({ ts: Date.now(), pid: process.pid, ...record }) + "\n")
}

export function logStart(server) {
	wireLog({ kind: "start", server, transport: transportKind, ppid: process.ppid, argv: process.argv.slice(2) })
	process.on("exit", (code) => wireLog({ kind: "exit", code }))
	for (const signal of ["SIGTERM", "SIGINT"]) {
		process.on(signal, () => {
			wireLog({ kind: "signal", signal })
			process.exit(0)
		})
	}
}

export function logMessage(message, extra = {}) {
	for (const one of Array.isArray(message) ? message : [message]) {
		wireLog({
			kind: "message",
			...extra,
			method: one?.method,
			id: one?.id,
			meta: one?.params?._meta,
			message: one,
		})
	}
}

/** process.stdin, with every newline-delimited JSON message logged on its way through. */
export function loggedStdin() {
	const input = new PassThrough()
	let buffered = ""
	process.stdin.on("data", (chunk) => {
		buffered += chunk.toString("utf8")
		let newline
		while ((newline = buffered.indexOf("\n")) !== -1) {
			const line = buffered.slice(0, newline).trim()
			buffered = buffered.slice(newline + 1)
			if (!line) continue
			try {
				logMessage(JSON.parse(line))
			} catch {
				wireLog({ kind: "unparsable", line })
			}
		}
		input.write(chunk)
	})
	process.stdin.on("end", () => {
		wireLog({ kind: "stdin-end" })
		input.end()
	})
	return input
}

async function readBody(req) {
	const chunks = []
	for await (const chunk of req) chunks.push(chunk)
	const raw = Buffer.concat(chunks).toString("utf8")
	if (!raw) return { raw, json: undefined }
	try {
		return { raw, json: JSON.parse(raw) }
	} catch {
		return { raw, json: undefined }
	}
}

/**
 * An HTTP server on an ephemeral port that logs method, URL, headers and body of
 * every request, the response status, and a "client-closed" record when the
 * client drops a response before the server finished it.
 */
export async function serveLoggedHttp(http, handle) {
	let sequence = 0
	const server = http.createServer(async (req, res) => {
		const request = ++sequence
		const { raw, json } = await readBody(req)
		wireLog({ kind: "http", request, httpMethod: req.method, url: req.url, headers: req.headers })
		if (json !== undefined) logMessage(json, { request })
		else if (raw) wireLog({ kind: "unparsable", request, line: raw })
		res.on("close", () => {
			const summary = { request, httpMethod: req.method, rpcMethod: json?.method, rpcId: json?.id }
			if (res.writableFinished) wireLog({ kind: "http-response", status: res.statusCode, ...summary })
			else wireLog({ kind: "client-closed", ...summary })
		})
		try {
			await handle(req, res, { raw, json })
		} catch (error) {
			wireLog({ kind: "server-error", request, error: String(error?.stack ?? error) })
			if (!res.headersSent) res.writeHead(500)
			res.end()
		}
	})
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
	const { port } = server.address()
	const url = `http://127.0.0.1:${port}/${transportKind === "sse" ? "sse" : "mcp"}`
	wireLog({ kind: "listening", port, url })
	if (values["port-file"]) fs.writeFileSync(values["port-file"], String(port))
	// The one line a parent process waits for.
	process.stdout.write(JSON.stringify({ listening: true, port, url }) + "\n")
}
