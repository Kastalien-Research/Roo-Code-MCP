/**
 * Pass/fail checks over a wire log (written by the fixture servers) and a CLI
 * `stream-json` transcript.
 */
import { readFileSync } from "node:fs"
import path from "node:path"

export const PROTOCOL_VERSION = "2026-07-28"

const META = {
	version: "io.modelcontextprotocol/protocolVersion",
	capabilities: "io.modelcontextprotocol/clientCapabilities",
	clientInfo: "io.modelcontextprotocol/clientInfo",
}

export function parseJsonLines(text) {
	return text.split("\n").flatMap((line) => {
		try {
			const value = JSON.parse(line)
			return value && typeof value === "object" ? [value] : []
		} catch {
			return []
		}
	})
}

export function readWire(file) {
	try {
		return parseJsonLines(readFileSync(file, "utf8"))
	} catch {
		return []
	}
}

/** Client requests and notifications, from either a stdio or an HTTP server. */
export function rpcMessages(wire) {
	return wire.flatMap((entry) => {
		const rpc = entry.kind === "message" ? entry.message : entry.kind === "http" ? entry.body : undefined
		return rpc?.method ? [{ ...rpc, ts: entry.ts, pid: entry.pid, headers: entry.headers }] : []
	})
}

export const toolCalls = (wire, tool) =>
	rpcMessages(wire).filter((m) => m.method === "tools/call" && m.params?.name === tool)

export const echoCalls = (wire, nonce) => toolCalls(wire, "echo").filter((m) => m.params.arguments?.text === nonce)

export const mcpResults = (events) =>
	events
		.filter((e) => e.type === "tool_result" && e.subtype === "mcp")
		.map((e) => String(e.tool_result?.output ?? ""))

const check = (name, ok, detail) => ({ name, ok: Boolean(ok), ...(detail !== undefined && { detail }) })

/**
 * Whether a skill's content reached the model. A `skill` call that finds nothing
 * is model behaviour; only a found skill's message carries its `source`.
 */
function skillLoaded(events) {
	const calls = events.filter((e) => e.type === "tool_use" && e.tool_use?.name === "skill")
	const streamed = Object.values(calls.reduce((byId, e) => ((byId[e.id] ??= []).push(e), byId), {}))

	return (
		calls.some((e) => e.tool_use.input?.source) ||
		streamed.some((parts) =>
			parts
				.map((e) => e.content ?? "")
				.join("")
				.includes('"source":'),
		)
	)
}

/** No skill was loaded, and there was none to list. Both fail if the evidence is missing. */
export function skillChecks(cellDir) {
	const read = (file) => {
		try {
			return readFileSync(path.join(cellDir, file), "utf8")
		} catch {
			return undefined
		}
	}
	const transcript = read("transcript.jsonl")
	const files = read("skill-files.json")

	return [
		check("transcript: no skill loaded", transcript !== undefined && !skillLoaded(parseJsonLines(transcript))),
		check("home and workspace: no SKILL.md, so the skills list was empty", files === "[]", files),
	]
}

/** echo with a fresh nonce, plus one resource read. */
export function toolAndResourceChecks({ wire, events, nonce, marker }) {
	const methods = new Set(rpcMessages(wire).map((m) => m.method))
	const results = mcpResults(events)

	return [
		check(
			"transcript: nonce in tool result",
			results.some((r) => r.includes(`echo: ${nonce}`)),
		),
		check(
			"transcript: resource text",
			results.some((r) => r.includes(marker)),
		),
		check("wire: tools/call echo with the nonce", echoCalls(wire, nonce).length > 0),
		...["tools/list", "resources/list", "resources/templates/list", "resources/read"].map((method) =>
			check(`wire: ${method}`, methods.has(method)),
		),
	]
}

/** Protocol-level expectations per cell. Only meaningful after the migration. */
export function protocolChecks(cell, wire) {
	const messages = rpcMessages(wire)
	const session = messages.find((m) => m.method === "tools/call")?.pid
	const initialize = messages.filter((m) => m.method === "initialize")
	const discover = messages.filter((m) => m.method === "server/discover")
	const inSession = messages.filter((m) => m.pid === session)
	const requests = inSession.filter((m) => m.id !== undefined)
	const http = wire.filter((e) => e.kind === "http")

	const envelope = () => {
		const bad = requests.filter((m) => {
			const meta = m.params?._meta
			return !(
				meta?.[META.version] === PROTOCOL_VERSION &&
				meta[META.capabilities] &&
				meta[META.clientInfo]?.name === "Roo Code"
			)
		})

		return [
			check(
				`wire: every session request carries the ${PROTOCOL_VERSION} _meta envelope`,
				requests.length > 0 && bad.length === 0,
				bad.map((m) => m.method),
			),
			check("wire: no initialize", initialize.length === 0),
		]
	}

	const fallback = () => {
		const at = (method) => inSession.findIndex((m) => m.method === method)
		return [
			check("wire: probed with server/discover", discover.length > 0),
			check(
				"wire: initialize then notifications/initialized",
				at("initialize") !== -1 && at("notifications/initialized") > at("initialize"),
			),
			check("wire: probe precedes initialize", discover[0]?.ts <= initialize[0]?.ts),
		]
	}

	switch (cell) {
		case "modern-stdio":
			return [
				check(
					"wire: server/discover received by a sibling process",
					discover.some((m) => m.pid !== session),
				),
				...envelope(),
			]
		case "modern-http": {
			const badHeaders = http.filter((e) => {
				const { method, params } = e.body ?? {}
				const name = params?.name ?? params?.uri
				const needsName = method === "tools/call" || method === "resources/read"
				return !(
					e.headers["mcp-protocol-version"] === PROTOCOL_VERSION &&
					e.headers["mcp-method"] === method &&
					(!needsName || e.headers["mcp-name"] === name)
				)
			})

			return [
				check("wire: POST only", http.length > 0 && http.every((e) => e.method === "POST")),
				check(
					"wire: MCP-Protocol-Version, Mcp-Method, Mcp-Name headers",
					http.length > 0 && badHeaders.length === 0,
					badHeaders.map((e) => `${e.method} ${e.body?.method}`),
				),
				check(
					"wire: no Mcp-Session-Id",
					http.every((e) => !e.headers["mcp-session-id"]),
				),
				...envelope(),
			]
		}
		case "legacy-stdio":
			return fallback()
		case "legacy-http": {
			// The probe's HTTP exchange must have been refused.
			const probe = wire.find((e) => e.kind === "http-closed" && e.rpcMethod === "server/discover")
			return [...fallback(), check("wire: probe rejected", probe?.status >= 400, probe?.status)]
		}
		case "legacy-sse":
			return [
				check("wire: initialize", initialize.length > 0),
				check("wire: no server/discover probe", discover.length === 0),
			]
		default:
			return []
	}
}

/** `timeout: 2` against the ten second `slow` tool. */
export function timeoutChecks({ wire, events, transport, after }) {
	const text = [
		...events.filter((e) => e.type === "error").map((e) => String(e.content ?? "")),
		...events.filter((e) => e.type === "tool_result").map((e) => String(e.tool_result?.output ?? "")),
	]
	const slow = toolCalls(wire, "slow")[0]
	const cancelled = rpcMessages(wire).find(
		(m) => m.method === "notifications/cancelled" && m.params?.requestId === slow?.id,
	)
	const closed = wire.find(
		(e) => e.kind === "http-closed" && e.rpcMethod === "tools/call" && e.rpcId === slow?.id && !e.finished,
	)
	const stoppedAt = transport === "http" ? (closed ?? cancelled)?.ts : cancelled?.ts
	const elapsed = slow && stoppedAt ? stoppedAt - slow.ts : undefined

	const checks = [
		check("wire: tools/call slow", slow),
		check(
			"transcript: timeout error",
			text.some((t) => /timed?[ -]?out/i.test(t)),
		),
		check("wire: client gave up about 2s after the call", elapsed >= 1500 && elapsed < 6000, `${elapsed}ms`),
	]

	if (!after) return checks

	return transport === "http"
		? [
				...checks,
				check("wire: request stream closed by the client", closed),
				check("wire: no notifications/cancelled POST", !cancelled),
			]
		: [...checks, check("wire: notifications/cancelled", cancelled)]
}
