/**
 * 2026-07-28 fixture server (@modelcontextprotocol/server 2.x), stdio or Streamable HTTP.
 * `legacy: "reject"` means a successful connection can only be a 2026-07-28 one.
 * Options: see harness.mjs.
 */

import { createMcpHandler, Server } from "@modelcontextprotocol/server"
import { serveStdio, StdioServerTransport } from "@modelcontextprotocol/server/stdio"

import { createHarness } from "./harness.mjs"
import { callTool, INSTRUCTIONS, readResource, RESOURCE_TEMPLATES, RESOURCES, TOOLS } from "./surface.mjs"

const harness = createHarness("modern")
const { slowMs, log } = harness

function buildServer() {
	const server = new Server(
		{ name: "mcp-fixture-modern", version: "1.0.0" },
		{ capabilities: { tools: {}, resources: {} }, instructions: INSTRUCTIONS },
	)

	server.setRequestHandler("tools/list", async () => ({ tools: TOOLS }))
	server.setRequestHandler("tools/call", async ({ params }, ctx) =>
		callTool(params.name, params.arguments, { slowMs, log, signal: ctx.mcpReq.signal }),
	)
	server.setRequestHandler("resources/list", async () => ({ resources: RESOURCES }))
	server.setRequestHandler("resources/templates/list", async () => ({ resourceTemplates: RESOURCE_TEMPLATES }))
	server.setRequestHandler("resources/read", async ({ params }) => readResource(params.uri))

	return server
}

const onerror = (error) => log({ kind: "event", event: "server-error", error: String(error?.message ?? error) })

if (harness.transport === "stdio") {
	serveStdio(buildServer, {
		legacy: "reject",
		transport: new StdioServerTransport(harness.tapStdin(), process.stdout),
		onerror,
	})
} else if (harness.transport === "http") {
	const handler = createMcpHandler(buildServer, { legacy: "reject", onerror })

	// Minimal node:http <-> Fetch adapter. A client that drops the connection aborts the request.
	harness.listen("/mcp", async (req, res, body, parsedBody) => {
		const abort = new AbortController()

		res.on("close", () => {
			if (!res.writableFinished) {
				abort.abort()
			}
		})

		const request = new Request(`http://${req.headers.host}${req.url}`, {
			method: req.method,
			headers: Object.entries(req.headers).map(([name, value]) => [name, [value].flat().join(", ")]),
			body: body.length ? body : undefined,
			signal: abort.signal,
		})

		const response = await handler.fetch(request, { parsedBody })
		res.writeHead(response.status, Object.fromEntries(response.headers))

		if (response.body) {
			res.flushHeaders()
			const reader = response.body.getReader()
			abort.signal.addEventListener("abort", () => reader.cancel().catch(() => {}))

			for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
				res.write(chunk.value)
			}
		}

		res.end()
	})
} else {
	throw new Error(`The modern fixture supports stdio and http, not "${harness.transport}"`)
}
