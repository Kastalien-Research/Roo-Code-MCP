#!/usr/bin/env node
/**
 * A 2026-07-28-only MCP server (`legacy: "reject"`), so a client that connects
 * to it can only be speaking the new protocol.
 */
import http from "node:http"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"

import { McpServer, ResourceTemplate, createMcpHandler, fromJsonSchema } from "@modelcontextprotocol/server"
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"

import {
	INSTRUCTIONS,
	RESOURCE,
	RESOURCE_TEMPLATE,
	SERVER_INFO,
	TOOLS,
	callTool,
	listen,
	logHttp,
	logLifecycle,
	options,
	readBody,
	resourceText,
	tapTransport,
	wireLog,
} from "./surface.mjs"

function createServer() {
	const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS })

	for (const { name, description, inputSchema } of TOOLS) {
		server.registerTool(name, { description, inputSchema: fromJsonSchema(inputSchema) }, (args) =>
			callTool(name, args),
		)
	}

	const { uri, name, ...metadata } = RESOURCE
	server.registerResource(name, uri, metadata, async (url) => ({
		contents: [{ uri: url.href, mimeType: metadata.mimeType, text: resourceText() }],
	}))

	const { uriTemplate, name: templateName, ...templateMetadata } = RESOURCE_TEMPLATE
	server.registerResource(
		templateName,
		new ResourceTemplate(uriTemplate, { list: undefined }),
		templateMetadata,
		async (url, { id }) => ({ contents: [{ uri: url.href, text: `item ${id}` }] }),
	)

	return server
}

const onerror = (error) => wireLog("server-error", { error: String(error?.message ?? error) })

logLifecycle()

if (options.transport === "stdio") {
	serveStdio(createServer, {
		legacy: "reject",
		transport: tapTransport(new StdioServerTransport()),
		onerror,
	})
} else {
	const handler = createMcpHandler(createServer, { legacy: "reject", onerror })

	// `createMcpHandler` is a web-standard fetch handler; adapt node:http to it.
	listen(
		http.createServer(async (req, res) => {
			const { text, json } = await readBody(req)
			logHttp(req, res, json)

			const abort = new AbortController()
			res.on("close", () => !res.writableFinished && abort.abort())

			try {
				const response = await handler.fetch(
					new Request(new URL(req.url, `http://${req.headers.host}`), {
						method: req.method,
						headers: req.headers,
						body: req.method === "GET" || req.method === "HEAD" ? undefined : text,
						signal: abort.signal,
					}),
				)

				if (res.destroyed) return
				res.writeHead(response.status, Object.fromEntries(response.headers))

				if (response.body) {
					await pipeline(Readable.fromWeb(response.body), res)
				} else {
					res.end()
				}
			} catch (error) {
				onerror(error)
				if (!res.headersSent && !res.destroyed) res.writeHead(500).end()
			}
		}),
	)
}
