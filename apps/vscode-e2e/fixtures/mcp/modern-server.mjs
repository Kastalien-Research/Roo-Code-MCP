// MCP fixture server that only speaks 2026-07-28 (`legacy: "reject"`), so a successful
// connection can only be a 2026-07-28 one. See shared.mjs for arguments and surface.

import { Readable } from "node:stream"

import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"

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
	const server = new McpServer({ name: "fixture-modern", version: "1.0.0" }, { instructions: INSTRUCTIONS })

	for (const [name, { description, inputSchema }] of Object.entries(TOOLS)) {
		server.registerTool(name, { description, inputSchema: fromJsonSchema(inputSchema) }, (args) =>
			callTool(name, args),
		)
	}

	server.registerResource("greeting", RESOURCE_URI, { mimeType: "text/plain" }, async (uri) => ({
		contents: [{ uri: uri.href, mimeType: "text/plain", text: RESOURCE_TEXT }],
	}))

	server.registerResource(
		"item",
		new ResourceTemplate(RESOURCE_TEMPLATE, { list: undefined }),
		{ mimeType: "text/plain" },
		async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${id}` }] }),
	)

	return server
}

const log = createWireLog("modern")

if (TRANSPORT === "stdio") {
	serveStdio(buildServer, {
		legacy: "reject",
		transport: new StdioServerTransport(loggedStdin(log), process.stdout),
	})
} else if (TRANSPORT === "http") {
	const handler = createMcpHandler(buildServer, { legacy: "reject" })

	listen(log, "/mcp", async (req, res, _body, text) => {
		// Node request -> web Request; a closed client connection aborts the exchange.
		const abort = new AbortController()
		res.on("close", () => abort.abort())

		const response = await handler.fetch(
			new Request(`http://${req.headers.host}${req.url}`, {
				method: req.method,
				headers: Object.entries(req.headers).map(([key, value]) => [key, [value].flat().join(", ")]),
				body: req.method === "GET" || req.method === "HEAD" ? undefined : text,
				signal: abort.signal,
			}),
		)

		if (abort.signal.aborted) {
			return
		}

		res.writeHead(response.status, Object.fromEntries(response.headers))

		if (!response.body) {
			res.end()
			return
		}

		Readable.fromWeb(response.body)
			.on("error", () => res.destroy())
			.pipe(res)
	})
} else {
	throw new Error(`Unsupported transport for the modern fixture: ${TRANSPORT}`)
}
