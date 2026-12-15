// A 2026-07-28-only MCP server (stdio or Streamable HTTP). Both serving entries run with
// `legacy: "reject"`, so a client that connects successfully can only have spoken 2026-07-28.
//
//   node modern-server.mjs --transport stdio|http --log <wire.jsonl> [--token <text>]

import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"

import { createWireLog, logLifecycle, parseArgs, serveHttp, slow, tappedStdin } from "./common.mjs"
import surface from "./surface.cjs"

const { transport, logPath, token } = parseArgs()
const log = createWireLog(logPath)

function createServer() {
	const server = new McpServer({ name: "fixture-modern", version: "1.0.0" }, { instructions: surface.INSTRUCTIONS })
	const [echoTool, slowTool] = surface.TOOLS

	server.registerTool(
		echoTool.name,
		{ description: echoTool.description, inputSchema: fromJsonSchema(echoTool.inputSchema) },
		async ({ message }) => ({ content: [{ type: "text", text: surface.echoText(message) }] }),
	)

	server.registerTool(
		slowTool.name,
		{ description: slowTool.description, inputSchema: fromJsonSchema(slowTool.inputSchema) },
		async (_args, ctx) => ({ content: [{ type: "text", text: await slow(log, ctx.mcpReq.signal) }] }),
	)

	server.registerResource("greeting", surface.RESOURCE_URI, { mimeType: "text/plain" }, async (uri) => ({
		contents: [{ uri: uri.href, mimeType: "text/plain", text: surface.resourceText(token) }],
	}))

	server.registerResource(
		"item",
		new ResourceTemplate(surface.RESOURCE_TEMPLATE, { list: undefined }),
		{ mimeType: "text/plain" },
		async (uri, { id }) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${id}` }] }),
	)

	return server
}

logLifecycle(log, { server: "modern", transport })

if (transport === "stdio") {
	serveStdio(createServer, {
		legacy: "reject",
		transport: new StdioServerTransport(tappedStdin(log), process.stdout),
		onerror: (error) => log("server-error", { error: error.message }),
	})
} else if (transport === "http") {
	const handler = createMcpHandler(createServer, {
		legacy: "reject",
		onerror: (error) => log("server-error", { error: error.message }),
	})

	serveHttp(log, async (req, res, _body, text) => {
		const abort = new AbortController()
		res.on("close", () => {
			if (!res.writableFinished) {
				abort.abort()
			}
		})

		const response = await handler.fetch(
			new Request(`http://${req.headers.host}${req.url}`, {
				method: req.method,
				headers: req.headers,
				body: req.method === "GET" || req.method === "HEAD" ? undefined : text,
				signal: abort.signal,
			}),
		)

		if (res.destroyed) {
			return
		}

		res.writeHead(response.status, Object.fromEntries(response.headers))

		if (response.body) {
			res.flushHeaders()
			const reader = response.body.getReader()
			res.on("close", () => reader.cancel().catch(() => {}))

			for (let part = await reader.read(); !part.done; part = await reader.read()) {
				res.write(part.value)
			}
		}

		res.end()
	})
} else {
	console.error(`modern fixture: unsupported transport "${transport}"`)
	process.exit(64)
}
