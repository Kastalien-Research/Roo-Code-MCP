// Pure checks over wire-log records and CLI stream-json events, used by
// run-direct-use.mjs. Each returns a list of { name, pass, detail }.
import { RESOURCE_TEXT, echoText } from "./surface.mjs"

const PROTOCOL = "2026-07-28"
const META = "io.modelcontextprotocol/"

export const check = (name, pass, detail = "") => ({ name, pass: Boolean(pass), detail })

export const messages = (wire) => wire.filter((record) => record.message?.method)
export const withMethod = (wire, method) => messages(wire).filter((record) => record.message.method === method)

export const mcpResults = (events) =>
	events
		.filter((event) => event.type === "tool_result" && event.subtype === "mcp")
		.map((event) => event.tool_result?.output ?? "")

export function transcriptChecks(events, nonce) {
	const results = mcpResults(events)
	const contains = (text) => results.some((output) => output.includes(text))

	return [
		check("transcript: echo nonce in MCP tool result", contains(echoText(nonce))),
		check("transcript: resource text in MCP result", contains(RESOURCE_TEXT)),
	]
}

function modernStdio(wire) {
	const sessionPid = withMethod(wire, "tools/list")[0]?.pid
	const discovers = withMethod(wire, "server/discover")
	const requests = messages(wire).filter((r) => r.pid === sessionPid && r.message.id !== undefined)

	const incomplete = requests.filter(({ message }) => {
		const meta = message.params?._meta
		return !(
			meta?.[`${META}protocolVersion`] === PROTOCOL &&
			meta?.[`${META}clientCapabilities`] &&
			meta?.[`${META}clientInfo`]?.name === "Roo Code"
		)
	})

	return [
		check(
			"wire: a sibling process receives server/discover",
			discovers.some((r) => r.pid !== sessionPid),
			`session pid ${sessionPid}, discover pids ${discovers.map((r) => r.pid).join(",")}`,
		),
		check(
			"wire: session requests carry the 2026-07-28 _meta envelope",
			requests.length > 0 && incomplete.length === 0,
			`${requests.length} requests, incomplete: ${incomplete.map((r) => r.message.method).join(",") || "none"}`,
		),
		check("wire: no initialize", withMethod(wire, "initialize").length === 0),
	]
}

function modernHttp(wire) {
	const requests = wire.filter((r) => r.kind === "http")
	const methods = [...new Set(requests.map((r) => r.method))]
	const bad = requests.filter((r) => r.headers["mcp-protocol-version"] !== PROTOCOL || !r.headers["mcp-method"])
	const named = requests.filter((r) => ["tools/call", "resources/read"].includes(r.message?.method))

	return [
		check("wire: POST only", requests.length > 0 && methods.join() === "POST", methods.join(",")),
		check("wire: MCP-Protocol-Version and Mcp-Method headers", requests.length > 0 && bad.length === 0),
		check(
			"wire: Mcp-Name on tools/call and resources/read",
			named.length > 0 && named.every((r) => r.headers["mcp-name"]),
			`${named.length} named requests`,
		),
		check(
			"wire: no Mcp-Session-Id",
			requests.every((r) => !r.headers["mcp-session-id"]),
		),
		check("wire: no initialize", withMethod(wire, "initialize").length === 0),
	]
}

function legacyHandshake(wire, { probe, initialized }) {
	const init = withMethod(wire, "initialize")[0]
	const discovers = withMethod(wire, "server/discover")
	const checks = [check("wire: initialize received", init)]

	if (initialized) {
		checks.push(check("wire: notifications/initialized received", withMethod(wire, "notifications/initialized")[0]))
	}

	checks.push(
		probe
			? check("wire: server/discover probe before initialize", discovers[0] && init && discovers[0].ts <= init.ts)
			: check("wire: no server/discover probe", discovers.length === 0),
	)

	return checks
}

/** Wire expectations for the five connect cells. `phase` is "baseline" or "after". */
export function wireChecks(cell, phase, wire) {
	const probe = phase === "after"

	switch (cell) {
		case "modern-stdio":
			return modernStdio(wire)
		case "modern-http":
			return modernHttp(wire)
		case "legacy-stdio":
			return legacyHandshake(wire, { probe, initialized: true })
		case "legacy-http": {
			const checks = legacyHandshake(wire, { probe, initialized: true })

			if (probe) {
				const rejected = wire.some(
					(r) => r.kind === "http-response" && r.rpcMethod === "server/discover" && r.status >= 400,
				)
				checks.push(check("wire: probe rejected", rejected))
			}

			return checks
		}
		case "legacy-sse":
			return [
				...legacyHandshake(wire, { probe: false, initialized: true }),
				check(
					"wire: SSE stream opened with GET",
					wire.some((r) => r.kind === "http" && r.method === "GET"),
				),
			]
		default:
			throw new Error(`No wire expectations for cell ${cell}`)
	}
}

/** A modern server on the unmodified client: it tries the old handshake and gets nowhere. */
export function expectedFailureChecks(events, wire) {
	const results = mcpResults(events)

	return [
		check("wire: client attempted initialize", withMethod(wire, "initialize")[0]),
		check("wire: no tools/list accepted or tools/call received", withMethod(wire, "tools/call").length === 0),
		check(
			"transcript: no echo or resource result",
			!results.some((output) => output.includes("echo: ") || output.includes(RESOURCE_TEXT)),
		),
	]
}

export function timeoutChecks(events, wire, transport) {
	const call = withMethod(wire, "tools/call").find((r) => r.message.params?.name === "slow")

	const cancel =
		transport === "http"
			? wire.find((r) => r.kind === "client-closed" && r.rpcMethod === "tools/call")
			: withMethod(wire, "notifications/cancelled")[0]

	const elapsed = call && cancel ? cancel.ts - call.ts : undefined

	const errors = events.filter((e) => e.type === "error" || (e.type === "tool_result" && e.subtype === "mcp"))
	const timedOut = errors.some((e) => /tim(ed)? ?out/i.test(e.content ?? e.tool_result?.output ?? ""))

	const checks = [
		check("transcript: tool error reports a timeout", timedOut),
		check("transcript: slow tool did not complete", !mcpResults(events).some((o) => o.includes("slept "))),
		check("wire: slow tool call received", call),
		check(
			transport === "http" ? "wire: request stream closed by client" : "wire: notifications/cancelled received",
			cancel,
		),
		check("wire: cancelled about 2s after the call", elapsed >= 1500 && elapsed <= 5000, `${elapsed} ms`),
	]

	if (transport === "http") {
		checks.push(
			check("wire: no notifications/cancelled POST", withMethod(wire, "notifications/cancelled").length === 0),
		)
	}

	return checks
}
