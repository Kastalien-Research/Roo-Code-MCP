// The surface both fixture servers expose, shared with the checks that read their wire logs.
// CommonJS so the VS Code e2e suite (compiled to CommonJS) can require it too.

const INSTRUCTIONS = "Fixture MCP server. Use echo to repeat a message and slow to wait."
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEMPLATE = "fixture://item/{id}"
const SLOW_MS = 10_000

const TOOLS = [
	{
		name: "echo",
		description: "Repeat the given message back",
		inputSchema: {
			type: "object",
			properties: { message: { type: "string" } },
			required: ["message"],
		},
	},
	{
		name: "slow",
		description: "Wait about ten seconds, then answer",
		inputSchema: { type: "object", properties: {} },
	},
]

const echoText = (message) => `echo: ${message}`
const resourceText = (token) => `fixture-resource ${token}`

module.exports = { INSTRUCTIONS, RESOURCE_URI, RESOURCE_TEMPLATE, SLOW_MS, TOOLS, echoText, resourceText }
