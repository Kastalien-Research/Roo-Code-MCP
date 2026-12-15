// MCP fixture that speaks only the 2026-07-28 protocol: `legacy: "reject"` on both
// transports, so a successful connection can be nothing else.
//
//   node modern-server.mjs --transport stdio --log wire.jsonl
//   node modern-server.mjs --transport http  --log wire.jsonl   (prints {"port":N}; endpoint /mcp)

import { createServer } from "node:http"
import { Readable } from "node:stream"

import { createMcpHandler, fromJsonSchema, McpServer, ResourceTemplate } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"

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

const { log, transport } = createWireLog("modern")

const text = (value) => ({ content: [{ type: "text", text: value }] })
const contents = (uri, value) => ({ contents: [{ uri: uri.href, mimeType: "text/plain", text: value }] })

function factory() {
	const server = new McpServer({ name: "roo-fixture-modern", version: "1.0.0" }, { instructions: INSTRUCTIONS })

	server.registerTool(
		ECHO_TOOL.name,
		{ description: ECHO_TOOL.description, inputSchema: fromJsonSchema(ECHO_TOOL.inputSchema) },
		async (args) => text(args.text),
	)

	server.registerTool(
		SLOW_TOOL.name,
		{ description: SLOW_TOOL.description, inputSchema: fromJsonSchema(SLOW_TOOL.inputSchema) },
		async () => {
			await sleep(SLOW_MS)
			return text("slow done")
		},
	)

	server.registerResource("greeting", RESOURCE_URI, { mimeType: "text/plain" }, async (uri) =>
		contents(uri, RESOURCE_TEXT),
	)

	server.registerResource(
		"item",
		new ResourceTemplate(RESOURCE_TEMPLATE_URI, { list: undefined }),
		{ mimeType: "text/plain" },
		async (uri, { id }) => contents(uri, `item ${id}`),
	)

	return server
}

if (transport === "stdio") {
	serveStdio(factory, {
		legacy: "reject",
		transport: new StdioServerTransport(tapStdin(log), process.stdout),
	})
} else {
	const handler = createMcpHandler(factory, { legacy: "reject" })

	const httpServer = createServer(async (req, res) => {
		const body = await readRequestBody(req)
		logHttp(log, req, res, parseBody(body))

		const abort = new AbortController()
		res.on("close", () => {
			if (!res.writableFinished) abort.abort()
		})

		try {
			const response = await handler.fetch(
				new Request(new URL(req.url, `http://${req.headers.host}`), {
					method: req.method,
					headers: req.headers,
					body: body || undefined,
					signal: abort.signal,
				}),
			)

			res.writeHead(response.status, Object.fromEntries(response.headers))

			if (!response.body) return res.end()

			// Send the headers now, so the client can abort a response stream that is still pending.
			res.flushHeaders()
			Readable.fromWeb(response.body)
				.on("error", () => res.destroy())
				.pipe(res)
		} catch (error) {
			if (abort.signal.aborted) return

			log("error", { error: String(error) })
			res.writeHead(500).end()
		}
	})

	listen(httpServer, log)
}
