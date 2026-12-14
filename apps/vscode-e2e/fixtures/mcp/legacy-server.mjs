/**
 * Pre-2026 fixture server (@modelcontextprotocol/sdk 1.12.0): stdio, Streamable HTTP
 * (stateful sessions) or HTTP+SSE. Options: see harness.mjs.
 */

import { randomUUID } from "node:crypto"

import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js"
import {
	CallToolRequestSchema,
	ListResourcesRequestSchema,
	ListResourceTemplatesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js"

import { createHarness } from "./harness.mjs"
import { callTool, INSTRUCTIONS, readResource, RESOURCE_TEMPLATES, RESOURCES, TOOLS } from "./surface.mjs"

const harness = createHarness("legacy")
const { slowMs, log } = harness

function buildServer() {
	const server = new Server(
		{ name: "mcp-fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }))
	server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) =>
		callTool(params.name, params.arguments, { slowMs, log, signal: extra.signal }),
	)
	server.setRequestHandler(ListResourcesRequestSchema, async () => ({ resources: RESOURCES }))
	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: RESOURCE_TEMPLATES,
	}))
	server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => readResource(params.uri))

	return server
}

const rpcError = (res, status, message) => {
	res.writeHead(status, { "content-type": "application/json" })
	res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

if (harness.transport === "stdio") {
	await buildServer().connect(new StdioServerTransport(harness.tapStdin(), process.stdout))
} else if (harness.transport === "http") {
	const sessions = new Map()

	harness.listen("/mcp", async (req, res, _body, parsedBody) => {
		const sessionId = req.headers["mcp-session-id"]
		let transport = sessions.get(sessionId)

		if (!transport) {
			if (sessionId) {
				return rpcError(res, 404, "Session not found")
			}

			if (parsedBody?.method !== "initialize") {
				return rpcError(res, 400, "Bad Request: no valid session ID provided")
			}

			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => sessions.set(id, transport),
			})
			transport.onclose = () => sessions.delete(transport.sessionId)
			await buildServer().connect(transport)
		}

		await transport.handleRequest(req, res, parsedBody)
	})
} else if (harness.transport === "sse") {
	const sessions = new Map()

	harness.listen("/sse", async (req, res, _body, parsedBody) => {
		const url = new URL(req.url, "http://127.0.0.1")

		if (req.method === "GET" && url.pathname === "/sse") {
			const transport = new SSEServerTransport("/messages", res)
			sessions.set(transport.sessionId, transport)
			res.on("close", () => sessions.delete(transport.sessionId))
			await buildServer().connect(transport)
		} else if (req.method === "POST" && url.pathname === "/messages") {
			const transport = sessions.get(url.searchParams.get("sessionId"))

			if (!transport) {
				return rpcError(res, 404, "Session not found")
			}

			await transport.handlePostMessage(req, res, parsedBody)
		} else {
			rpcError(res, 405, "Method not allowed")
		}
	})
} else {
	throw new Error(`Unknown transport "${harness.transport}"`)
}
