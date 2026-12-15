// The surface both fixture servers expose, so the only difference between them is
// the protocol era they speak.

export const INSTRUCTIONS = "Roo MCP fixture server. Use echo to repeat text and slow to wait."

export const RESOURCE_URI = "fixture://greeting"
export const RESOURCE_TEXT = "roo-mcp-fixture resource: amber-lighthouse-4417"
export const RESOURCE_TEMPLATE_URI = "fixture://items/{id}"

export const SLOW_MS = 10_000

export const ECHO_TOOL = {
	name: "echo",
	description: "Returns the given text unchanged.",
	inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
}

export const SLOW_TOOL = {
	name: "slow",
	description: "Waits about 10 seconds, then returns.",
	inputSchema: { type: "object", properties: {} },
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
