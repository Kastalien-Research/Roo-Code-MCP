// A server of the pre-2026 era (@modelcontextprotocol/sdk 1.12.0, `initialize`
// handshake) over stdio, Streamable HTTP (with sessions) or HTTP+SSE.
import { randomUUID } from "node:crypto"
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
	CallToolRequestSchema,
	isInitializeRequest,
	ListResourcesRequestSchema,
	ListResourceTemplatesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

import * as surface from "./shared.mjs"

const options = surface.parseOptions()
const log = surface.createWireLog(options.logPath)
surface.logLifecycle(log, { era: "legacy", transport: options.transport, tag: options.tag, argv: process.argv })

const text = (value) => ({ content: [{ type: "text", text: value }] })

function buildServer() {
	const server = new Server(surface.SERVER_INFO, {
		capabilities: { tools: {}, resources: {} },
		instructions: surface.INSTRUCTIONS,
	})

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: Object.entries(surface.TOOLS).map(([name, tool]) => ({ name, ...tool })),
	}))

	server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
		if (params.name === "echo") {
			return text(`echo: ${params.arguments?.text}`)
		}

		if (params.name === "slow") {
			try {
				await delay(options.slowMs, undefined, { signal: extra.signal })
			} catch (error) {
				log("tool-aborted", { tool: "slow" })
				throw error
			}

			return text(`slow finished after ${options.slowMs} ms`)
		}

		throw new Error(`Unknown tool: ${params.name}`)
	})

	server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: [surface.RESOURCE] }))

	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [surface.RESOURCE_TEMPLATE],
	}))

	server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
		const item = /^fixture:\/\/item\/([^/]+)$/.exec(uri)
		const content =
			uri === surface.RESOURCE.uri ? surface.RESOURCE_TEXT : item ? surface.itemText(item[1]) : undefined

		if (content === undefined) {
			throw new Error(`Unknown resource: ${uri}`)
		}

		return { contents: [{ uri, mimeType: "text/plain", text: content }] }
	})

	server.onerror = (error) => log("server-error", { error: String(error?.message ?? error) })

	return server
}

const jsonRpcError = (res, status, message) =>
	res
		.writeHead(status, { "content-type": "application/json" })
		.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))

// Stateful Streamable HTTP, as in the SDK 1.x examples.
function streamableHttpRoutes() {
	const sessions = new Map()

	return async (req, res, pathname, body) => {
		if (pathname !== "/mcp") {
			res.writeHead(404).end()
			return
		}

		const sessionId = req.headers["mcp-session-id"]
		let transport = sessionId ? sessions.get(sessionId) : undefined

		if (!transport) {
			if (sessionId || req.method !== "POST" || !isInitializeRequest(body)) {
				jsonRpcError(res, 400, "Bad Request: No valid session ID provided")
				return
			}

			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => sessions.set(id, transport),
			})
			transport.onclose = () => sessions.delete(transport.sessionId)
			await buildServer().connect(transport)
		}

		await transport.handleRequest(req, res, body)
	}
}

// HTTP+SSE: GET /sse opens the stream, messages are POSTed to /messages.
function sseRoutes() {
	const sessions = new Map()

	return async (req, res, pathname, body) => {
		if (req.method === "GET" && pathname === "/sse") {
			const transport = new SSEServerTransport("/messages", res)
			sessions.set(transport.sessionId, transport)
			res.on("close", () => sessions.delete(transport.sessionId))
			await buildServer().connect(transport)
		} else if (req.method === "POST" && pathname === "/messages") {
			const sessionId = new URL(req.url, "http://localhost").searchParams.get("sessionId")
			const transport = sessions.get(sessionId)

			if (!transport) {
				jsonRpcError(res, 400, "Bad Request: No transport found for sessionId")
				return
			}

			await transport.handlePostMessage(req, res, body)
		} else {
			res.writeHead(404).end()
		}
	}
}

if (options.transport === "stdio") {
	surface.tapStdin(log)
	await buildServer().connect(new StdioServerTransport())
} else if (options.transport === "http" || options.transport === "sse") {
	const route = options.transport === "http" ? streamableHttpRoutes() : sseRoutes()

	const httpServer = createServer(async (req, res) => {
		try {
			const body = await surface.logHttpRequest(log, req, res)
			await route(req, res, new URL(req.url, "http://localhost").pathname, body)
		} catch (error) {
			log("server-error", { error: String(error?.message ?? error) })

			if (!res.headersSent) {
				res.writeHead(500).end()
			}
		}
	})

	surface.listen(log, httpServer, options.transport === "http" ? "/mcp" : "/sse")
} else {
	console.error(`legacy-server: unsupported transport "${options.transport}" (stdio | http | sse)`)
	process.exit(64)
}
