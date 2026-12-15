// A pre-2026 MCP server built on SDK 1.12.0, the SDK Roo Code used before the migration.
//
//   node legacy-server.mjs --transport stdio|http|sse --log <wire.jsonl> [--token <text>]
//
// Streamable HTTP is served at /mcp (sessionful), SSE at /sse with POSTs to /messages.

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

import { createWireLog, logLifecycle, parseArgs, serveHttp, slow, tappedStdin } from "./common.mjs"
import surface from "./surface.cjs"

const { transport, logPath, token } = parseArgs()
const log = createWireLog(logPath)

function createServer() {
	const server = new Server(
		{ name: "fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: surface.INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: surface.TOOLS }))

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const { name, arguments: args } = request.params

		if (name === "echo") {
			return { content: [{ type: "text", text: surface.echoText(args?.message) }] }
		}

		if (name === "slow") {
			return { content: [{ type: "text", text: await slow(log, extra.signal) }] }
		}

		return { content: [{ type: "text", text: `unknown tool ${name}` }], isError: true }
	})

	server.setRequestHandler(ListResourcesRequestSchema, async () => ({
		resources: [{ uri: surface.RESOURCE_URI, name: "greeting", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [{ uriTemplate: surface.RESOURCE_TEMPLATE, name: "item", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
		const { uri } = request.params
		const item = uri.match(/^fixture:\/\/item\/([^/]+)$/)

		if (!item && uri !== surface.RESOURCE_URI) {
			throw new Error(`unknown resource ${uri}`)
		}

		const text = item ? `item ${item[1]}` : surface.resourceText(token)
		return { contents: [{ uri, mimeType: "text/plain", text }] }
	})

	return server
}

const refuse = (res, status, message) => {
	res.writeHead(status, { "content-type": "application/json" })
	res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

logLifecycle(log, { server: "legacy", transport })

if (transport === "stdio") {
	await createServer().connect(new StdioServerTransport(tappedStdin(log), process.stdout))
} else if (transport === "http") {
	const sessions = new Map()

	serveHttp(log, async (req, res, body) => {
		if (new URL(req.url, "http://localhost").pathname !== "/mcp") {
			return refuse(res, 404, "Not found")
		}

		const sessionId = req.headers["mcp-session-id"]
		let session = sessionId ? sessions.get(sessionId) : undefined

		if (!session) {
			if (req.method !== "POST" || sessionId || !isInitializeRequest(body)) {
				return refuse(res, 400, "Bad Request: No valid session ID provided")
			}

			session = new StreamableHTTPServerTransport({
				sessionIdGenerator: randomUUID,
				onsessioninitialized: (id) => sessions.set(id, session),
			})
			await createServer().connect(session)
		}

		await session.handleRequest(req, res, body)
	})
} else if (transport === "sse") {
	const sessions = new Map()

	serveHttp(log, async (req, res, body) => {
		const url = new URL(req.url, "http://localhost")

		if (req.method === "GET" && url.pathname === "/sse") {
			const session = new SSEServerTransport("/messages", res)
			sessions.set(session.sessionId, session)
			res.on("close", () => sessions.delete(session.sessionId))
			return createServer().connect(session)
		}

		const session = sessions.get(url.searchParams.get("sessionId"))

		if (req.method === "POST" && url.pathname === "/messages" && session) {
			return session.handlePostMessage(req, res, body)
		}

		return refuse(res, 404, "Not found")
	})
} else {
	console.error(`legacy fixture: unsupported transport "${transport}"`)
	process.exit(64)
}
