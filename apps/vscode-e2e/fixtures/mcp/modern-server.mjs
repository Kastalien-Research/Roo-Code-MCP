#!/usr/bin/env node
// A 2026-07-28-only fixture server (@modelcontextprotocol/server 2.5.0).
// `legacy: "reject"` refuses the 2025 `initialize` handshake, so a client that
// connects can only have done so with 2026-07-28.
//
//   node modern-server.mjs [--transport stdio|http] --log <wire.jsonl> [--tag <text>] [--port-file <path>]
//
// HTTP binds an ephemeral port and prints {"listening":true,"port":N,"url":...}.
import http from "node:http"
import { McpServer, ResourceTemplate, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server"
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"

import * as fixture from "./common.mjs"

// Plain JSON Schema rather than zod: the repo pins zod 3.25.76, with which this
// SDK prints a fallback warning on stderr, and Roo records stderr as a server error.
const objectSchema = (properties, required = []) => fromJsonSchema({ type: "object", properties, required })

function createServer() {
	const server = new McpServer({ name: "fixture-modern", version: "1.0.0" }, { instructions: fixture.INSTRUCTIONS })
	server.registerTool(
		"echo",
		{ description: "Return the given text.", inputSchema: objectSchema({ text: { type: "string" } }, ["text"]) },
		async ({ text }) => ({ content: [{ type: "text", text: fixture.echoText(text) }] }),
	)
	server.registerTool(
		"slow",
		{
			description: "Wait for the given number of seconds (default 10), then return.",
			inputSchema: objectSchema({ seconds: { type: "number" } }),
		},
		async ({ seconds = fixture.DEFAULT_SLOW_SECONDS }) => {
			await fixture.sleep(seconds * 1000)
			return { content: [{ type: "text", text: fixture.slowText(seconds) }] }
		},
	)
	server.registerResource(
		"greeting",
		fixture.RESOURCE_URI,
		{ description: "A fixed greeting.", mimeType: "text/plain" },
		async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: fixture.RESOURCE_TEXT }] }),
	)
	server.registerResource(
		"item",
		new ResourceTemplate(fixture.TEMPLATE_URI, { list: undefined }),
		{ description: "One item by id.", mimeType: "text/plain" },
		async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${id}` }] }),
	)
	return server
}

/** node:http <-> the handler's web-standard fetch face. A dropped connection aborts the request. */
function nodeAdapter(handler) {
	return async (req, res, { raw }) => {
		const abort = new AbortController()
		res.on("close", () => {
			if (!res.writableFinished) abort.abort()
		})
		const headers = new Headers()
		for (const [name, value] of Object.entries(req.headers)) {
			headers.set(name, Array.isArray(value) ? value.join(", ") : value)
		}
		const response = await handler.fetch(
			new Request(new URL(req.url, `http://${req.headers.host}`), {
				method: req.method,
				headers,
				body: req.method === "GET" || req.method === "HEAD" ? undefined : raw,
				signal: abort.signal,
			}),
		)
		if (res.destroyed) return
		res.writeHead(response.status, Object.fromEntries(response.headers))
		if (!response.body) return void res.end()
		res.flushHeaders()
		const reader = response.body.getReader()
		abort.signal.addEventListener("abort", () => reader.cancel().catch(() => {}))
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			res.write(value)
		}
		if (!abort.signal.aborted) res.end()
	}
}

fixture.logStart("modern")

if (fixture.transportKind === "stdio") {
	serveStdio(createServer, {
		legacy: "reject",
		transport: new StdioServerTransport(fixture.loggedStdin(), process.stdout),
		onerror: (error) => fixture.wireLog({ kind: "server-error", error: error.message }),
	})
} else if (fixture.transportKind === "http") {
	const handler = createMcpHandler(createServer, {
		legacy: "reject",
		onerror: (error) => fixture.wireLog({ kind: "server-error", error: error.message }),
	})
	await fixture.serveLoggedHttp(http, nodeAdapter(handler))
} else {
	throw new Error(`modern-server: unknown --transport ${fixture.transportKind}`)
}
