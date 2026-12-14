#!/usr/bin/env node
/**
 * A pre-2026 MCP server built on @modelcontextprotocol/sdk 1.12.0, served over
 * stdio, Streamable HTTP (sessionful) or HTTP+SSE.
 */
import { randomUUID } from "node:crypto"
import http from "node:http"

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
	CallToolRequestSchema,
	ListResourceTemplatesRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
	isInitializeRequest,
} from "@modelcontextprotocol/sdk/types.js"

import {
	INSTRUCTIONS,
	RESOURCE,
	RESOURCE_TEMPLATE,
	SERVER_INFO,
	TOOLS,
	callTool,
	listen,
	logHttp,
	logLifecycle,
	options,
	readBody,
	resourceText,
	tapTransport,
} from "./surface.mjs"

function createServer() {
	const server = new Server(SERVER_INFO, {
		capabilities: { tools: {}, resources: {} },
		instructions: INSTRUCTIONS,
	})

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => callTool(params.name, params.arguments))
	server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [RESOURCE] }))
	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [RESOURCE_TEMPLATE],
	}))
	server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({
		contents: [{ uri: params.uri, mimeType: RESOURCE.mimeType, text: resourceText() }],
	}))

	return server
}

logLifecycle()

if (options.transport === "stdio") {
	process.stdin.on("end", () => process.exit(0))
	await createServer().connect(tapTransport(new StdioServerTransport()))
} else if (options.transport === "http") {
	const sessions = new Map()

	listen(
		http.createServer(async (req, res) => {
			const { json } = await readBody(req)
			logHttp(req, res, json)

			const sessionId = req.headers["mcp-session-id"]
			let transport = sessions.get(sessionId)

			if (!transport) {
				if (sessionId) {
					res.writeHead(404).end("Session not found")
					return
				}

				transport = new StreamableHTTPServerTransport({
					sessionIdGenerator: () => randomUUID(),
					onsessioninitialized: (id) => sessions.set(id, transport),
				})

				// A first request that is not `initialize` is refused by the
				// transport itself ("Server not initialized").
				if (req.method === "POST" && isInitializeRequest(json)) {
					transport.onclose = () => sessions.delete(transport.sessionId)
				}

				await createServer().connect(transport)
			}

			await transport.handleRequest(req, res, json)
		}),
	)
} else if (options.transport === "sse") {
	const sessions = new Map()

	listen(
		http.createServer(async (req, res) => {
			const url = new URL(req.url, "http://127.0.0.1")
			const { json } = await readBody(req)
			logHttp(req, res, json)

			if (req.method === "GET" && url.pathname === "/sse") {
				const transport = new SSEServerTransport("/messages", res)
				sessions.set(transport.sessionId, transport)
				res.on("close", () => sessions.delete(transport.sessionId))
				await createServer().connect(transport)
			} else if (req.method === "POST" && url.pathname === "/messages") {
				const transport = sessions.get(url.searchParams.get("sessionId"))

				if (!transport) {
					res.writeHead(404).end("Session not found")
					return
				}

				await transport.handlePostMessage(req, res, json)
			} else {
				// No Streamable HTTP endpoint here, as on a pure HTTP+SSE server.
				res.writeHead(404).end()
			}
		}),
	)
} else {
	console.error(`Unknown transport: ${options.transport}`)
	process.exit(1)
}
