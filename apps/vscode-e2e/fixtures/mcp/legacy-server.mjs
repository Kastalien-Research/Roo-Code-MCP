// MCP fixture of exactly the era Roo Code's client speaks before the upgrade
// (@modelcontextprotocol/sdk 1.12.0).
//
//   node legacy-server.mjs --transport stdio --log wire.jsonl
//   node legacy-server.mjs --transport http  --log wire.jsonl
//       prints {"port":N}; serves Streamable HTTP on /mcp and HTTP+SSE on /sse

import { randomUUID } from "node:crypto"
import { createServer } from "node:http"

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
	ECHO_TOOL,
	INSTRUCTIONS,
	RESOURCE_TEMPLATE_URI,
	RESOURCE_TEXT,
	RESOURCE_URI,
	sleep,
	SLOW_MS,
	SLOW_TOOL,
} from "./surface.mjs"
import { createWireLog, listen, logHttp, parseBody, readRequestBody, tapStdin } from "./wire-log.mjs"

const { log, transport } = createWireLog("legacy")

function createMcpServer() {
	const server = new Server(
		{ name: "roo-fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [ECHO_TOOL, SLOW_TOOL] }))

	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		if (params.name === ECHO_TOOL.name) {
			return { content: [{ type: "text", text: String(params.arguments?.text) }] }
		}

		if (params.name === SLOW_TOOL.name) {
			await sleep(SLOW_MS)
			return { content: [{ type: "text", text: "slow done" }] }
		}

		throw new Error(`Unknown tool: ${params.name}`)
	})

	server.setRequestHandler(ListResourcesRequestSchema, async () => ({
		resources: [{ uri: RESOURCE_URI, name: "greeting", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [{ uriTemplate: RESOURCE_TEMPLATE_URI, name: "item", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ReadResourceRequestSchema, async ({ params }) => {
		const item = params.uri.match(/^fixture:\/\/items\/(.+)$/)

		if (params.uri !== RESOURCE_URI && !item) {
			throw new Error(`Unknown resource: ${params.uri}`)
		}

		const text = item ? `item ${item[1]}` : RESOURCE_TEXT
		return { contents: [{ uri: params.uri, mimeType: "text/plain", text }] }
	})

	return server
}

if (transport === "stdio") {
	await createMcpServer().connect(new StdioServerTransport(tapStdin(log), process.stdout))
} else {
	const streamableSessions = new Map()
	const sseSessions = new Map()

	const httpServer = createServer(async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1")
		const body = req.method === "POST" ? parseBody(await readRequestBody(req)) : undefined
		logHttp(log, req, res, body)

		try {
			if (url.pathname === "/mcp") {
				const sessionId = req.headers["mcp-session-id"]
				let session = streamableSessions.get(sessionId)

				if (sessionId && !session) return res.writeHead(404).end("Session not found")

				if (!session) {
					// A fresh transport accepts only `initialize`; the SDK itself rejects anything else.
					session = new StreamableHTTPServerTransport({
						sessionIdGenerator: randomUUID,
						onsessioninitialized: (id) => streamableSessions.set(id, session),
					})
					session.onclose = () => streamableSessions.delete(session.sessionId)
					await createMcpServer().connect(session)
				}

				await session.handleRequest(req, res, body)
			} else if (url.pathname === "/sse" && req.method === "GET") {
				const session = new SSEServerTransport("/messages", res)
				sseSessions.set(session.sessionId, session)
				res.on("close", () => sseSessions.delete(session.sessionId))
				await createMcpServer().connect(session)
			} else if (url.pathname === "/messages" && req.method === "POST") {
				const session = sseSessions.get(url.searchParams.get("sessionId"))

				if (!session) return res.writeHead(404).end("Session not found")

				await session.handlePostMessage(req, res, body)
			} else {
				res.writeHead(404).end()
			}
		} catch (error) {
			log("error", { error: String(error) })

			if (!res.headersSent) res.writeHead(500)

			res.end()
		}
	})

	listen(httpServer, log)
}
