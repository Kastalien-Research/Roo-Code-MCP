// Fixture server of the pre-2026 era: @modelcontextprotocol/sdk 1.12.0, with
// the same surface as modern-server.mjs.
//
//   node legacy-server.mjs --transport stdio|http|sse --log <wire.jsonl>

import { randomUUID } from "node:crypto"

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

import {
	ECHO_TOOL,
	INSTRUCTIONS,
	listen,
	options,
	RESOURCE_TEXT,
	RESOURCE_URI,
	slow,
	SLOW_TOOL,
	startProcessLog,
	tappedStdin,
	TEMPLATE_URI,
} from "./common.mjs"

startProcessLog("legacy")

function buildServer() {
	const server = new Server(
		{ name: "roo-mcp-fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [ECHO_TOOL, SLOW_TOOL] }))

	server.setRequestHandler(CallToolRequestSchema, async ({ params }, { signal }) => {
		if (params.name === ECHO_TOOL.name) {
			return { content: [{ type: "text", text: `echo: ${params.arguments?.message}` }] }
		}

		if (params.name === SLOW_TOOL.name) {
			return slow(params.arguments, signal)
		}

		return { content: [{ type: "text", text: `unknown tool ${params.name}` }], isError: true }
	})

	server.setRequestHandler(ListResourcesRequestSchema, async () => ({
		resources: [{ uri: RESOURCE_URI, name: "greeting", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [{ uriTemplate: TEMPLATE_URI, name: "item", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
		const item = params.uri.match(/^fixture:\/\/items\/(.+)$/)

		if (params.uri !== RESOURCE_URI && !item) {
			throw new Error(`unknown resource ${params.uri}`)
		}

		const text = item ? `item ${item[1]}` : RESOURCE_TEXT
		return { contents: [{ uri: params.uri, mimeType: "text/plain", text }] }
	})

	return server
}

function rejectRequest(res, status, message) {
	res.writeHead(status, { "content-type": "application/json" })
	res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

if (options.transport === "stdio") {
	await buildServer().connect(new StdioServerTransport(tappedStdin(), process.stdout))
} else if (options.transport === "http") {
	// Sessionful Streamable HTTP, as in the 1.x SDK's reference server.
	const sessions = new Map()

	listen("/mcp", async (req, res, body) => {
		const sessionId = req.headers["mcp-session-id"]
		let transport = sessionId ? sessions.get(sessionId) : undefined

		if (!transport) {
			if (sessionId || req.method !== "POST" || !isInitializeRequest(body)) {
				return rejectRequest(res, 400, "Bad Request: No valid session ID provided")
			}

			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => sessions.set(id, transport),
			})
			transport.onclose = () => sessions.delete(transport.sessionId)
			await buildServer().connect(transport)
		}

		await transport.handleRequest(req, res, body)
	})
} else if (options.transport === "sse") {
	const sessions = new Map()

	listen("/sse", async (req, res, body) => {
		const url = new URL(req.url, "http://127.0.0.1")

		if (req.method === "GET" && url.pathname === "/sse") {
			const transport = new SSEServerTransport("/messages", res)
			sessions.set(transport.sessionId, transport)
			res.on("close", () => sessions.delete(transport.sessionId))
			await buildServer().connect(transport)
			return
		}

		const transport = sessions.get(url.searchParams.get("sessionId"))

		if (req.method === "POST" && url.pathname === "/messages" && transport) {
			await transport.handlePostMessage(req, res, body)
			return
		}

		rejectRequest(res, 404, "Not Found")
	})
} else {
	throw new Error(`legacy-server: unsupported transport "${options.transport}"`)
}
