/**
 * The surface both fixture servers expose, so that only the protocol era differs.
 * Plain JSON Schema and plain objects: nothing here depends on either SDK.
 */

export const INSTRUCTIONS = "MCP fixture server. Use the echo tool to repeat text and read fixture://greeting."

export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "fixture-resource: the greeting is heliotrope-lantern"

export const TOOLS = [
	{
		name: "echo",
		description: "Returns the given text, prefixed with 'echo: '.",
		inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
	},
	{
		name: "slow",
		description: "Sleeps for a while, then returns. Used to exercise timeouts.",
		inputSchema: { type: "object", properties: {} },
	},
]

export const RESOURCES = [{ uri: RESOURCE_URI, name: "greeting", mimeType: "text/plain" }]

export const RESOURCE_TEMPLATES = [{ uriTemplate: "fixture://items/{id}", name: "item", mimeType: "text/plain" }]

export function readResource(uri) {
	const item = /^fixture:\/\/items\/([^/]+)$/.exec(uri)

	if (uri !== RESOURCE_URI && !item) {
		throw new Error(`Unknown resource: ${uri}`)
	}

	return { contents: [{ uri, mimeType: "text/plain", text: item ? `fixture-item: ${item[1]}` : RESOURCE_TEXT }] }
}

export async function callTool(name, args, { slowMs, signal, log }) {
	if (name === "echo") {
		return { content: [{ type: "text", text: `echo: ${args?.text}` }] }
	}

	if (name === "slow") {
		await new Promise((resolve) => {
			const timer = setTimeout(resolve, slowMs)

			signal?.addEventListener("abort", () => {
				clearTimeout(timer)
				log({ kind: "event", event: "slow-aborted" })
				resolve()
			})
		})

		log({ kind: "event", event: "slow-finished", aborted: Boolean(signal?.aborted) })
		return { content: [{ type: "text", text: `slow: finished after ${slowMs} ms` }] }
	}

	throw new Error(`Unknown tool: ${name}`)
}
