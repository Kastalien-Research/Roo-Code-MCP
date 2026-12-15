// A 2026-07-28-only MCP server (SDK v2). `legacy: "reject"` means a successful
// connection can only have used the 2026-07-28 protocol.
//
// Usage: node modern-server.mjs <stdio|http> [--log <path>] [--slow-ms <ms>] [--label <text>]

import { createServer } from "node:http"

import { McpServer, ResourceTemplate, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server"
import { serveStdio } from "@modelcontextprotocol/server/stdio"

import {
	ECHO_TOOL,
	INSTRUCTIONS,
	RESOURCE,
	RESOURCE_TEMPLATE,
	RESOURCE_TEXT,
	SLOW_TOOL,
	echoText,
	listen,
	logHttp,
	logStdin,
	parseFixtureArgs,
	runSlow,
} from "./common.mjs"

const options = parseFixtureArgs("modern")
const text = (value) => ({ content: [{ type: "text", text: value }] })

function buildServer() {
	const server = new McpServer({ name: "fixture-modern", version: "1.0.0" }, { instructions: INSTRUCTIONS })

	server.registerTool(
		ECHO_TOOL.name,
		{ description: ECHO_TOOL.description, inputSchema: fromJsonSchema(ECHO_TOOL.inputSchema) },
		async (args) => text(echoText(options, args.text)),
	)

	server.registerTool(
		SLOW_TOOL.name,
		{ description: SLOW_TOOL.description, inputSchema: fromJsonSchema(SLOW_TOOL.inputSchema) },
		async (_args, ctx) => text(await runSlow(options, ctx.mcpReq.signal)),
	)

	server.registerResource(RESOURCE.name, RESOURCE.uri, { mimeType: RESOURCE.mimeType }, async (uri) => ({
		contents: [{ uri: uri.href, mimeType: RESOURCE.mimeType, text: RESOURCE_TEXT }],
	}))

	server.registerResource(
		RESOURCE_TEMPLATE.name,
		new ResourceTemplate(RESOURCE_TEMPLATE.uriTemplate, { list: undefined }),
		{ mimeType: RESOURCE_TEMPLATE.mimeType },
		async (uri, { name }) => ({ contents: [{ uri: uri.href, text: `Hello, ${name}` }] }),
	)

	return server
}

if (options.transport === "stdio") {
	logStdin(options)
	serveStdio(buildServer, { legacy: "reject" })
} else if (options.transport === "http") {
	const handler = createMcpHandler(buildServer, { legacy: "reject" })

	const httpServer = createServer(async (req, res) => {
		// The client cancels a 2026-07-28 request by closing its response stream.
		const abort = new AbortController()
		res.on("close", () => !res.writableFinished && abort.abort())

		try {
			const { raw } = await logHttp(options, req, res)

			const request = new Request(new URL(req.url, `http://${req.headers.host}`), {
				method: req.method,
				headers: Object.entries(req.headers).flatMap(([key, value]) =>
					[value].flat().map((item) => [key, item]),
				),
				body: req.method === "GET" || req.method === "HEAD" ? undefined : raw,
				signal: abort.signal,
			})

			const response = await handler.fetch(request)

			if (res.destroyed) {
				return
			}

			res.writeHead(response.status, Object.fromEntries(response.headers))

			for await (const chunk of response.body ?? []) {
				res.write(chunk)
			}

			res.end()
		} catch (error) {
			options.log("server-error", { error: String(error) })

			if (!res.destroyed) {
				res.writeHead(500).end()
			}
		}
	})

	listen(options, httpServer)
} else {
	throw new Error(`Unknown transport: ${options.transport}`)
}
