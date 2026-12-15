// A 2026-07-28-only MCP server. `legacy: "reject"` on both entry points means a
// successful connection can only have negotiated the new revision.
//
//   node modern-server.mjs [--transport stdio|http] [--wire-log <file>]
import { createServer } from "node:http"

import { McpServer, ResourceTemplate, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"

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

if (transport !== "stdio" && transport !== "http") {
	throw new Error(`Unknown transport: ${transport}`)
}

const log = createWireLog("modern", transport)
const onerror = (error) => log("server-error", { error: String(error?.message ?? error) })
const text = (value) => ({ content: [{ type: "text", text: value }] })

function createFixtureServer(context) {
	log("instance", { era: context?.era })

	const server = new McpServer({ name: "fixture-modern", version: "1.0.0" }, { instructions: INSTRUCTIONS })

	server.registerTool(
		ECHO_TOOL.name,
		{ description: ECHO_TOOL.description, inputSchema: fromJsonSchema(ECHO_TOOL.inputSchema) },
		async (args) => text(echoText(args.text)),
	)

	server.registerTool(
		SLOW_TOOL.name,
		{ description: SLOW_TOOL.description, inputSchema: fromJsonSchema(SLOW_TOOL.inputSchema) },
		async (args, ctx) => text(await slow(log, args.seconds, ctx?.mcpReq?.signal)),
	)

	server.registerResource("greeting", RESOURCE_URI, { mimeType: "text/plain" }, async (uri) => ({
		contents: [{ uri: uri.href, mimeType: "text/plain", text: RESOURCE_TEXT }],
	}))

	server.registerResource(
		"item",
		new ResourceTemplate(TEMPLATE_URI, { list: undefined }),
		{ mimeType: "text/plain" },
		async (uri, variables) => ({
			contents: [{ uri: uri.href, mimeType: "text/plain", text: `item ${variables.id}` }],
		}),
	)

	return server
}

if (transport === "stdio") {
	serveStdio(createFixtureServer, { legacy: "reject", onerror })
	// Added after the transport's own listener, within the same tick, so both see every chunk.
	tapStdin(log)
} else {
	const handler = createMcpHandler(createFixtureServer, { legacy: "reject", onerror })

	const httpServer = createServer(async (req, res) => {
		try {
			const body = await readBody(req)
			logHttp(log, req, res, parseJson(body))

			const controller = new AbortController()
			res.on("close", () => {
				if (!res.writableFinished) {
					controller.abort()
				}
			})

			const headers = new Headers()
			for (const [name, value] of Object.entries(req.headers)) {
				headers.set(name, Array.isArray(value) ? value.join(", ") : value)
			}

			const request = new Request(`http://${req.headers.host}${req.url}`, {
				method: req.method,
				headers,
				body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
				signal: controller.signal,
			})

			const response = await handler.fetch(request)

			if (res.destroyed) {
				return
			}

			res.writeHead(response.status, Object.fromEntries(response.headers))

			if (response.body) {
				for await (const chunk of response.body) {
					res.write(chunk)
				}
			}

			res.end()
		} catch (error) {
			onerror(error)

			if (!res.destroyed) {
				res.statusCode = 500
				res.end()
			}
		}
	})

	listen(httpServer, "/mcp", log)
}
