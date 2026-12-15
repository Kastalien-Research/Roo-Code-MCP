// Judgements over a fixture's JSONL wire log (the "Wire log shows" column of the plan's Step 2
// table). Used by run-direct-use.mjs and by the VS Code e2e suite.
//
// Every function returns [{ name, ok, detail }]. A check is ok only when the log contains
// positive evidence for it: "no X" checks also require that there was traffic to look at.

const fs = require("node:fs")

const VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
const CLIENT_INFO_KEY = "io.modelcontextprotocol/clientInfo"
const CLIENT_CAPABILITIES_KEY = "io.modelcontextprotocol/clientCapabilities"
const MODERN_VERSION = "2026-07-28"

const check = (name, ok, detail = "") => ({ name, ok: Boolean(ok), detail: String(detail) })

function readJsonl(path) {
	if (!fs.existsSync(path)) {
		return []
	}

	return fs
		.readFileSync(path, "utf8")
		.split("\n")
		.filter((line) => line.trim())
		.flatMap((line) => {
			try {
				return [JSON.parse(line)]
			} catch {
				return []
			}
		})
}

/** Inbound JSON-RPC messages in arrival order, as { method, id, params, pid, httpId, ts, seq }. */
function inbound(events) {
	return events.flatMap((event, seq) =>
		event.event === "message" && event.message?.method
			? [{ ...event.message, pid: event.pid, httpId: event.httpId, ts: event.ts, seq }]
			: [],
	)
}

const isRequest = (message) => message.id !== undefined
const methodsOf = (messages) => messages.map((message) => message.method).join(", ")
const toolCalls = (messages, tool) =>
	messages.filter((message) => message.method === "tools/call" && message.params?.name === tool)

/** The echo call and the resource read reached the server. */
function usageChecks(messages, { nonce, uri }) {
	return [
		check(
			"wire: tools/call echo received with this run's nonce",
			toolCalls(messages, "echo").some((message) => message.params?.arguments?.message === nonce),
			`methods: ${methodsOf(messages)}`,
		),
		check(
			"wire: resources/read received for the fixture resource",
			messages.some((message) => message.method === "resources/read" && message.params?.uri === uri),
		),
	]
}

/** Every session request carries the 2026-07-28 per-request envelope. */
function envelopeChecks(requests) {
	const every = (predicate) => requests.length > 0 && requests.every(predicate)
	const failing = (predicate) => {
		const bad = requests.filter((message) => !predicate(message))
		return requests.length === 0 ? "no requests received" : bad.length ? `missing on: ${methodsOf(bad)}` : ""
	}
	const meta = (message) => message.params?._meta ?? {}

	return [
		["_meta protocolVersion is 2026-07-28", (m) => meta(m)[VERSION_KEY] === MODERN_VERSION],
		["_meta carries clientCapabilities", (m) => typeof meta(m)[CLIENT_CAPABILITIES_KEY] === "object"],
		['_meta clientInfo.name is "Roo Code"', (m) => meta(m)[CLIENT_INFO_KEY]?.name === "Roo Code"],
	].map(([name, predicate]) => check(`wire: every request's ${name}`, every(predicate), failing(predicate)))
}

const noInitialize = (messages) =>
	check(
		"wire: no initialize",
		messages.length > 0 && !messages.some((message) => message.method === "initialize"),
		messages.length === 0 ? "no messages received" : "",
	)

function modernStdioChecks(events, context) {
	const messages = inbound(events)
	const session = toolCalls(messages, "echo")[0]?.pid ?? messages.find((m) => m.method === "tools/list")?.pid
	const sessionRequests = messages.filter((message) => message.pid === session && isRequest(message))

	return [
		check(
			"wire: a sibling process (not the session) received server/discover",
			session !== undefined &&
				messages.some((message) => message.method === "server/discover" && message.pid !== session),
			`session pid ${session ?? "none"}; discover pids ${messages
				.filter((message) => message.method === "server/discover")
				.map((message) => message.pid)
				.join(", ")}`,
		),
		...envelopeChecks(sessionRequests),
		noInitialize(messages),
		...usageChecks(messages, context),
	]
}

function modernHttpChecks(events, context) {
	const messages = inbound(events)
	const httpRequests = events.filter((event) => event.event === "http-request")
	const posts = httpRequests.filter((request) => request.method === "POST")
	const requestsWithHeaders = messages
		.filter(isRequest)
		.map((message) => ({ message, headers: httpRequests.find((r) => r.httpId === message.httpId)?.headers ?? {} }))
	const named = requestsWithHeaders.filter(({ message }) =>
		["tools/call", "resources/read", "prompts/get"].includes(message.method),
	)
	const all = (list, predicate) => list.length > 0 && list.every(predicate)

	return [
		check(
			"wire: POST only (no GET, no DELETE)",
			all(httpRequests, (request) => request.method === "POST"),
			httpRequests.map((request) => request.method).join(", "),
		),
		check(
			"wire: every POST has MCP-Protocol-Version: 2026-07-28",
			all(posts, (request) => request.headers["mcp-protocol-version"] === MODERN_VERSION),
		),
		check(
			"wire: every request has Mcp-Method matching its body",
			all(requestsWithHeaders, ({ message, headers }) => headers["mcp-method"] === message.method),
		),
		check(
			"wire: tools/call and resources/read have Mcp-Name",
			all(named, ({ message, headers }) => headers["mcp-name"] === (message.params?.name ?? message.params?.uri)),
		),
		check(
			"wire: no Mcp-Session-Id",
			all(httpRequests, (request) => !("mcp-session-id" in request.headers)),
		),
		...envelopeChecks(messages.filter(isRequest)),
		noInitialize(messages),
		...usageChecks(messages, context),
	]
}

/** initialize, then notifications/initialized, in the process that served the echo call. */
function handshakeChecks(messages) {
	const initialize = messages.find((message) => message.method === "initialize")
	const session = toolCalls(messages, "echo")[0]?.pid ?? initialize?.pid

	return [
		check(
			"wire: initialize then notifications/initialized",
			messages.some(
				(message) =>
					message.method === "notifications/initialized" &&
					message.pid === session &&
					messages.some((m) => m.method === "initialize" && m.pid === session && m.seq < message.seq),
			),
			`methods: ${methodsOf(messages)}`,
		),
	]
}

/** phase "baseline" is the unmigrated client, which sends no probe. */
function legacyStdioChecks(events, context) {
	const messages = inbound(events)
	const discover = messages.find((message) => message.method === "server/discover")
	const initialize = messages.find((message) => message.method === "initialize")
	const probe =
		context.phase === "baseline"
			? []
			: [check("wire: server/discover probe before initialize", discover && discover.seq < initialize?.seq)]

	return [...probe, ...handshakeChecks(messages), ...usageChecks(messages, context)]
}

function legacyHttpChecks(events, context) {
	const messages = inbound(events)
	const discover = messages.find((message) => message.method === "server/discover")
	const initialize = messages.find((message) => message.method === "initialize")
	const discoverClose = events.find((event) => event.event === "http-close" && event.httpId === discover?.httpId)
	const probe =
		context.phase === "baseline"
			? []
			: [
					check(
						"wire: server/discover probe rejected, then initialize",
						discover && discover.seq < initialize?.seq && discoverClose?.status >= 400,
						`probe status ${discoverClose?.status ?? "no probe"}`,
					),
				]

	return [...probe, ...handshakeChecks(messages), ...usageChecks(messages, context)]
}

function legacySseChecks(events, context) {
	const messages = inbound(events)

	return [
		check(
			"wire: event stream opened with GET /sse",
			events.some((event) => event.event === "http-request" && event.method === "GET" && event.url === "/sse"),
		),
		check(
			"wire: initialize only, no server/discover probe",
			messages[0]?.method === "initialize" && !messages.some((message) => message.method === "server/discover"),
			`methods: ${methodsOf(messages)}`,
		),
		...handshakeChecks(messages),
		...usageChecks(messages, context),
	]
}

/** timeout: 2 against `slow`: the client gives up at about two seconds and says so on the wire. */
function timeoutChecks(events, { transport }) {
	const messages = inbound(events)
	const call = toolCalls(messages, "slow")[0]
	const after = (ts) => (call && ts ? ts - call.ts : undefined)
	const inWindow = (ms) => ms !== undefined && ms >= 1_500 && ms <= 6_000
	const cancelled = messages.find((message) => message.method === "notifications/cancelled")
	const received = check("wire: tools/call slow received", call, `methods: ${methodsOf(messages)}`)

	if (transport === "stdio") {
		const ms = after(cancelled?.ts)

		return [
			received,
			check(
				"wire: notifications/cancelled for that call after about 2 s",
				cancelled?.params?.requestId === call?.id && inWindow(ms),
				`after ${ms ?? "never"} ms`,
			),
		]
	}

	const close = events.find((event) => event.event === "http-close" && call && event.httpId === call.httpId)
	const ms = after(close?.ts)

	return [
		received,
		check(
			"wire: client closed the request stream after about 2 s",
			close?.finished === false && inWindow(ms),
			`finished=${close?.finished}, after ${ms ?? "never"} ms`,
		),
		check("wire: no notifications/cancelled POST", call && !cancelled),
	]
}

module.exports = {
	check,
	readJsonl,
	inbound,
	modernStdioChecks,
	modernHttpChecks,
	legacyStdioChecks,
	legacyHttpChecks,
	legacySseChecks,
	timeoutChecks,
	envelopeChecks,
}
