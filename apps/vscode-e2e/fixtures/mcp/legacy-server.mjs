// MCP fixture server of the pre-2026 era (@modelcontextprotocol/sdk 1.12.0) over stdio,
// Streamable HTTP (sessionful) and SSE. See shared.mjs for arguments and surface.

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

import {
	callTool,
	createWireLog,
	INSTRUCTIONS,
	listen,
	loggedStdin,
	RESOURCE_TEMPLATE,
	RESOURCE_TEXT,
	RESOURCE_URI,
	TOOLS,
	TRANSPORT,
} from "./shared.mjs"

function buildServer() {
	const server = new Server(
		{ name: "fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: Object.entries(TOOLS).map(([name, tool]) => ({ name, ...tool })),
	}))
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => callTool(params.name, params.arguments))
	server.setRequestHandler(ListResourcesRequestSchema, async () => ({
		resources: [{ uri: RESOURCE_URI, name: "greeting", mimeType: "text/plain" }],
	}))
	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [{ uriTemplate: RESOURCE_TEMPLATE, name: "item", mimeType: "text/plain" }],
	}))
	server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => ({
		contents: [
			{
				uri: params.uri,
				mimeType: "text/plain",
				text: params.uri === RESOURCE_URI ? RESOURCE_TEXT : `item ${params.uri.split("/").pop()}`,
			},
		],
	}))

	return server
}

const log = createWireLog("legacy")
const sessions = new Map()

if (TRANSPORT === "stdio") {
	await buildServer().connect(new StdioServerTransport(loggedStdin(log), process.stdout))
} else if (TRANSPORT === "http") {
	listen(log, "/mcp", async (req, res, body) => {
		let transport = sessions.get(req.headers["mcp-session-id"])

		if (!transport) {
			// A request without a known session: the transport rejects anything but `initialize`.
			transport = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (sessionId) => sessions.set(sessionId, transport),
			})
			await buildServer().connect(transport)
		}

		await transport.handleRequest(req, res, body)
	})
} else if (TRANSPORT === "sse") {
	listen(log, "/sse", async (req, res, body) => {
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

		res.writeHead(404).end()
	})
} else {
	throw new Error(`Unsupported transport for the legacy fixture: ${TRANSPORT}`)
}
