// A 2026-07-28-only MCP server (`legacy: "reject"`), over stdio or Streamable HTTP.
// A client that connects to it can only be speaking 2026-07-28.
import { createServer } from "node:http"
import { setTimeout as delay } from "node:timers/promises"

import { toNodeHandler } from "@modelcontextprotocol/node"
import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"

import * as surface from "./shared.mjs"

const options = surface.parseOptions()
const log = surface.createWireLog(options.logPath)
surface.logLifecycle(log, { era: "modern", transport: options.transport, tag: options.tag, argv: process.argv })

const text = (value) => ({ content: [{ type: "text", text: value }] })

function buildServer() {
	const server = new McpServer(surface.SERVER_INFO, { instructions: surface.INSTRUCTIONS })

	server.registerTool(
		"echo",
		{
			description: surface.TOOLS.echo.description,
			inputSchema: fromJsonSchema(surface.TOOLS.echo.inputSchema),
		},
		async (args) => text(`echo: ${args.text}`),
	)

	server.registerTool(
		"slow",
		{
			description: surface.TOOLS.slow.description,
			inputSchema: fromJsonSchema(surface.TOOLS.slow.inputSchema),
		},
		async (_args, ctx) => {
			try {
				await delay(options.slowMs, undefined, { signal: ctx.mcpReq.signal })
			} catch (error) {
				log("tool-aborted", { tool: "slow" })
				throw error
			}

			return text(`slow finished after ${options.slowMs} ms`)
		},
	)

	const { name, uri, mimeType } = surface.RESOURCE

	server.registerResource(name, uri, { mimeType }, async (requested) => ({
		contents: [{ uri: requested.href, mimeType, text: surface.RESOURCE_TEXT }],
	}))

	server.registerResource(
		surface.RESOURCE_TEMPLATE.name,
		new ResourceTemplate(surface.RESOURCE_TEMPLATE.uriTemplate, { list: undefined }),
		{ mimeType: surface.RESOURCE_TEMPLATE.mimeType },
		async (requested, variables) => ({
			contents: [{ uri: requested.href, mimeType: "text/plain", text: surface.itemText(variables.id) }],
		}),
	)

	return server
}

const onerror = (error) => log("server-error", { error: String(error?.message ?? error) })

if (options.transport === "stdio") {
	surface.tapStdin(log)
	serveStdio(buildServer, { legacy: "reject", onerror })
} else if (options.transport === "http") {
	const handle = toNodeHandler(createMcpHandler(buildServer, { legacy: "reject", onerror }), { onerror })

	const httpServer = createServer(async (req, res) => {
		try {
			const body = await surface.logHttpRequest(log, req, res)

			if (new URL(req.url, "http://localhost").pathname !== "/mcp") {
				res.writeHead(404).end()
				return
			}

			await handle(req, res, body)
		} catch (error) {
			onerror(error)

			if (!res.headersSent) {
				res.writeHead(500).end()
			}
		}
	})

	surface.listen(log, httpServer, "/mcp")
} else {
	console.error(`modern-server: unsupported transport "${options.transport}" (stdio | http)`)
	process.exit(64)
}
