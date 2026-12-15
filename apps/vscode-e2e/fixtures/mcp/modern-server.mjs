// Fixture server that speaks MCP 2026-07-28 only (`legacy: "reject"`), so a
// successful connection can only be a 2026-07-28 one.
//
//   node modern-server.mjs --transport stdio|http --log <wire.jsonl>

import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"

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
	wire,
} from "./common.mjs"

startProcessLog("modern")

function buildServer() {
	const server = new McpServer({ name: "roo-mcp-fixture-modern", version: "1.0.0" }, { instructions: INSTRUCTIONS })

	server.registerTool(
		ECHO_TOOL.name,
		{ description: ECHO_TOOL.description, inputSchema: fromJsonSchema(ECHO_TOOL.inputSchema) },
		async ({ message }) => ({ content: [{ type: "text", text: `echo: ${message}` }] }),
	)

	server.registerTool(
		SLOW_TOOL.name,
		{ description: SLOW_TOOL.description, inputSchema: fromJsonSchema(SLOW_TOOL.inputSchema) },
		async (args, ctx) => slow(args, ctx.mcpReq.signal),
	)

	server.registerResource("greeting", RESOURCE_URI, { mimeType: "text/plain" }, async (uri) => ({
		contents: [{ uri: uri.href, mimeType: "text/plain", text: RESOURCE_TEXT }],
	}))

	server.registerResource(
		"item",
		new ResourceTemplate(TEMPLATE_URI, { list: undefined }),
		{ mimeType: "text/plain" },
		async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${id}` }] }),
	)

	return server
}

const onerror = (error) => wire("server-error", { error: String(error?.message ?? error) })

if (options.transport === "stdio") {
	serveStdio(buildServer, {
		legacy: "reject",
		transport: new StdioServerTransport(tappedStdin(), process.stdout),
		onerror,
	})
} else if (options.transport === "http") {
	const handle = toNodeHandler(createMcpHandler(buildServer, { legacy: "reject", onerror }), { onerror })
	listen("/mcp", (req, res, body) => handle(req, res, body))
} else {
	throw new Error(`modern-server: unsupported transport "${options.transport}"`)
}
