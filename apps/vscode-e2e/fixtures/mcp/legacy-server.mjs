#!/usr/bin/env node
// A pre-2026 fixture server built on @modelcontextprotocol/sdk 1.12.0 (installed
// under the alias `mcp-sdk-legacy`): a server of exactly today's era.
//
//   node legacy-server.mjs [--transport stdio|http|sse] --log <wire.jsonl> [--tag <text>] [--port-file <path>]
//
// HTTP and SSE bind an ephemeral port and print {"listening":true,"port":N,"url":...}.
import { randomUUID } from "node:crypto"
import http from "node:http"
import { McpServer, ResourceTemplate } from "mcp-sdk-legacy/server/mcp.js"
import { SSEServerTransport } from "mcp-sdk-legacy/server/sse.js"
import { StdioServerTransport } from "mcp-sdk-legacy/server/stdio.js"
import { StreamableHTTPServerTransport } from "mcp-sdk-legacy/server/streamableHttp.js"
import { z } from "zod"

import * as fixture from "./common.mjs"

function createServer() {
	const server = new McpServer({ name: "fixture-legacy", version: "1.0.0" }, { instructions: fixture.INSTRUCTIONS })
	server.tool("echo", "Return the given text.", { text: z.string() }, async ({ text }) => ({
		content: [{ type: "text", text: fixture.echoText(text) }],
	}))
	server.tool(
		"slow",
		"Wait for the given number of seconds (default 10), then return.",
		{ seconds: z.number().optional() },
		async ({ seconds = fixture.DEFAULT_SLOW_SECONDS }) => {
			await fixture.sleep(seconds * 1000)
			return { content: [{ type: "text", text: fixture.slowText(seconds) }] }
		},
	)
	server.resource(
		"greeting",
		fixture.RESOURCE_URI,
		{ description: "A fixed greeting.", mimeType: "text/plain" },
		async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: fixture.RESOURCE_TEXT }] }),
	)
	server.resource(
		"item",
		new ResourceTemplate(fixture.TEMPLATE_URI, { list: undefined }),
		{ description: "One item by id.", mimeType: "text/plain" },
		async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${id}` }] }),
	)
	return server
}

/** Streamable HTTP with sessions, the way a 2025 server is usually deployed. */
function streamableHttpHandler() {
	const sessions = new Map()
	return async (req, res, { json }) => {
		if (new URL(req.url, "http://localhost").pathname !== "/mcp") return void res.writeHead(404).end()
		const sessionId = req.headers["mcp-session-id"]
		let transport = sessionId ? sessions.get(sessionId) : undefined
		if (!transport) {
			if (sessionId) return void res.writeHead(404).end("Session not found")
			const isInitialize = [json].flat().some((message) => message?.method === "initialize")
			if (!isInitialize) return void res.writeHead(400).end("Bad Request: No valid session ID provided")
			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => sessions.set(id, transport),
			})
			transport.onclose = () => sessions.delete(transport.sessionId)
			await createServer().connect(transport)
		}
		await transport.handleRequest(req, res, json)
	}
}

/** The 2024-11-05 HTTP+SSE transport: GET /sse for the stream, POST /messages for requests. */
function sseHandler() {
	const sessions = new Map()
	return async (req, res, { json }) => {
		const url = new URL(req.url, "http://localhost")
		if (req.method === "GET" && url.pathname === "/sse") {
			const transport = new SSEServerTransport("/messages", res)
			sessions.set(transport.sessionId, transport)
			res.on("close", () => sessions.delete(transport.sessionId))
			await createServer().connect(transport)
			return
		}
		const transport = sessions.get(url.searchParams.get("sessionId"))
		if (req.method !== "POST" || url.pathname !== "/messages" || !transport) return void res.writeHead(404).end()
		await transport.handlePostMessage(req, res, json)
	}
}

fixture.logStart("legacy")

if (fixture.transportKind === "stdio") {
	await createServer().connect(new StdioServerTransport(fixture.loggedStdin(), process.stdout))
} else if (fixture.transportKind === "http") {
	await fixture.serveLoggedHttp(http, streamableHttpHandler())
} else if (fixture.transportKind === "sse") {
	await fixture.serveLoggedHttp(http, sseHandler())
} else {
	throw new Error(`legacy-server: unknown --transport ${fixture.transportKind}`)
}
