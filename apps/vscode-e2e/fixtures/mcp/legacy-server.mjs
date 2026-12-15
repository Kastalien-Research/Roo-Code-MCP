// A pre-2026 MCP server built on SDK 1.12.0, the version the client used before
// the upgrade. It only understands the `initialize` handshake.
//
//   node legacy-server.mjs [--transport stdio|http|sse] [--wire-log <file>]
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
} from "@modelcontextprotocol/sdk/types.js"

import {
	ECHO_TOOL,
	INSTRUCTIONS,
	RESOURCE_TEXT,
	RESOURCE_URI,
	SLOW_TOOL,
	TEMPLATE_URI,
	argValue,
	createWireLog,
	echoText,
	listen,
	logHttp,
	parseJson,
	readBody,
	slow,
	tapStdin,
} from "./surface.mjs"

const transport = argValue("--transport") ?? "stdio"

if (!["stdio", "http", "sse"].includes(transport)) {
	throw new Error(`Unknown transport: ${transport}`)
}

const log = createWireLog("legacy", transport)

function createFixtureServer() {
	const server = new Server(
		{ name: "fixture-legacy", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [ECHO_TOOL, SLOW_TOOL] }))

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const { name, arguments: args = {} } = request.params

		if (name === ECHO_TOOL.name) {
			return { content: [{ type: "text", text: echoText(args.text) }] }
		}

		if (name === SLOW_TOOL.name) {
			return { content: [{ type: "text", text: await slow(log, args.seconds, extra?.signal) }] }
		}

		throw new Error(`Unknown tool: ${name}`)
	})

	server.setRequestHandler(ListResourcesRequestSchema, async () => ({
		resources: [{ uri: RESOURCE_URI, name: "greeting", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
		resourceTemplates: [{ uriTemplate: TEMPLATE_URI, name: "item", mimeType: "text/plain" }],
	}))

	server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
		const { uri } = request.params
		const item = /^fixture:\/\/items\/(.+)$/.exec(uri)

		if (uri !== RESOURCE_URI && !item) {
			throw new Error(`Unknown resource: ${uri}`)
		}

		return { contents: [{ uri, mimeType: "text/plain", text: item ? `item ${item[1]}` : RESOURCE_TEXT }] }
	})

	return server
}

const reject = (res, status, message) => {
	res.writeHead(status, { "content-type": "application/json" })
	res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }))
}

/** Sessionful Streamable HTTP, as in the 1.12.0 examples. */
function streamableHttpHandler() {
	const sessions = new Map()

	return async (req, res) => {
		const body = parseJson(await readBody(req))
		logHttp(log, req, res, body)

		let session = sessions.get(req.headers["mcp-session-id"])

		if (!session) {
			if (req.method !== "POST" || body?.method !== "initialize") {
				return reject(res, 400, "Bad Request: No valid session ID provided")
			}

			session = new StreamableHTTPServerTransport({
				sessionIdGenerator: () => randomUUID(),
				onsessioninitialized: (id) => sessions.set(id, session),
			})
			await createFixtureServer().connect(session)
		}

		await session.handleRequest(req, res, body)
	}
}

/** The deprecated HTTP+SSE transport: GET /sse for the stream, POST /messages for requests. */
function sseHandler() {
	const sessions = new Map()

	return async (req, res) => {
		const url = new URL(req.url, "http://127.0.0.1")
		const body = parseJson(await readBody(req))
		logHttp(log, req, res, body)

		if (req.method === "GET" && url.pathname === "/sse") {
			const session = new SSEServerTransport("/messages", res)
			sessions.set(session.sessionId, session)
			res.on("close", () => sessions.delete(session.sessionId))
			await createFixtureServer().connect(session)
			return
		}

		const session = sessions.get(url.searchParams.get("sessionId"))

		if (req.method === "POST" && url.pathname === "/messages" && session) {
			await session.handlePostMessage(req, res, body)
			return
		}

		reject(res, 404, "Not found")
	}
}

if (transport === "stdio") {
	tapStdin(log)
	await createFixtureServer().connect(new StdioServerTransport())
} else {
	const handle = transport === "http" ? streamableHttpHandler() : sseHandler()

	const httpServer = createServer((req, res) => {
		handle(req, res).catch((error) => {
			log("server-error", { error: String(error?.message ?? error) })

			if (!res.headersSent) {
				res.statusCode = 500
				res.end()
			}
		})
	})

	listen(httpServer, transport === "http" ? "/mcp" : "/sse", log)
}
