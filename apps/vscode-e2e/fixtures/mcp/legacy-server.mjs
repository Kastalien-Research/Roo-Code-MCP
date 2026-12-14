// A pre-2026 MCP server (SDK 1.12.0, newest protocol 2025-03-26) with the same
// surface as modern-server.mjs.
//
// Usage: node legacy-server.mjs <stdio|http|sse> [--log <path>] [--slow-ms <ms>] [--label <text>]

import { randomUUID } from "node:crypto"
import { createServer } from "node:http"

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
	ECHO_TOOL,
	INSTRUCTIONS,
	RESOURCE,
	RESOURCE_TEMPLATE,
	RESOURCE_TEXT,
	RESOURCE_URI,
	SLOW_TOOL,
	echoText,
	listen,
	logHttp,
	logStdin,
	parseFixtureArgs,
	runSlow,
} from "./common.mjs"

const options = parseFixtureArgs("legacy")
const text = (value) => ({ content: [{ type: "text", text: value }] })

function buildServer() {
	const server = new Server(
		{ name: "fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [ECHO_TOOL, SLOW_TOOL] }))
	server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [RESOURCE] }))
	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [RESOURCE_TEMPLATE],
	}))

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const { name, arguments: args } = request.params

		if (name === ECHO_TOOL.name) {
			return text(echoText(options, args?.text))
		}

		if (name === SLOW_TOOL.name) {
			return text(await runSlow(options, extra.signal))
		}

		throw new Error(`Unknown tool: ${name}`)
	})

	server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
		const { uri } = request.params
		const greeting = uri.match(/^fixture:\/\/greeting\/(.+)$/)

		if (uri !== RESOURCE_URI && !greeting) {
			throw new Error(`Unknown resource: ${uri}`)
		}

		return { contents: [{ uri, text: greeting ? `Hello, ${greeting[1]}` : RESOURCE_TEXT }] }
	})

	return server
}

/** Sessionful Streamable HTTP, as in the 1.12.0 SDK's own example server. */
function handleStreamableHttp(sessions) {
	return async (req, res, body) => {
		const sessionId = req.headers["mcp-session-id"]
		let transport = sessions.get(sessionId)

		if (!transport) {
			if (sessionId || req.method !== "POST" || !isInitializeRequest(body)) {
				res.writeHead(400, { "content-type": "application/json" }).end(
					JSON.stringify({
						jsonrpc: "2.0",
						error: { code: -32000, message: "Bad Request: Server not initialized" },
						id: null,
					}),
				)
				return
			}

			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: randomUUID,
				onsessioninitialized: (id) => sessions.set(id, transport),
			})
			await buildServer().connect(transport)
		}

		await transport.handleRequest(req, res, body)
	}
}

/** The 2024-11-05 HTTP+SSE transport: GET /sse for the stream, POST /messages for requests. */
function handleSse(sessions) {
	return async (req, res, body) => {
		const url = new URL(req.url, "http://localhost")

		if (req.method === "GET" && url.pathname === "/sse") {
			const transport = new SSEServerTransport("/messages", res)
			sessions.set(transport.sessionId, transport)
			res.on("close", () => sessions.delete(transport.sessionId))
			await buildServer().connect(transport)
			return
		}

		const transport = sessions.get(url.searchParams.get("sessionId"))

		if (req.method !== "POST" || url.pathname !== "/messages" || !transport) {
			res.writeHead(404).end()
			return
		}

		await transport.handlePostMessage(req, res, body)
	}
}

if (options.transport === "stdio") {
	logStdin(options)
	await buildServer().connect(new StdioServerTransport())
} else if (options.transport === "http" || options.transport === "sse") {
	const handle = (options.transport === "http" ? handleStreamableHttp : handleSse)(new Map())

	const httpServer = createServer(async (req, res) => {
		try {
			const { body } = await logHttp(options, req, res)
			await handle(req, res, body)
		} catch (error) {
			options.log("server-error", { error: String(error) })

			if (!res.headersSent) {
				res.writeHead(500).end()
			}
		}
	})

	listen(options, httpServer)
} else {
	throw new Error(`Unknown transport: ${options.transport}`)
}
