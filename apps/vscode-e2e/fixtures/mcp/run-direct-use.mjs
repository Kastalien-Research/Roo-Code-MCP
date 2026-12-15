#!/usr/bin/env node
// Direct use of Roo Code's MCP client through apps/cli against the fixture servers,
// with a real model. See README.md in this folder.

import { spawn, spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"

import { RESOURCE_TEXT, RESOURCE_URI, sleep } from "./surface.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "../../../..")
const CLI_DIR = join(ROOT, "apps/cli")
const CLI = join(CLI_DIR, "dist/index.js")
const EXTENSION = join(ROOT, "src/dist")
const HEAVY = process.env.MCP_HEAVY_SH ?? resolve(ROOT, "../_shared/heavy.sh")
const MODEL = process.env.MCP_DIRECT_USE_MODEL ?? "openai/gpt-4.1"
const KEY = process.env.OPENROUTER_API_KEY
const PROTOCOL = "2026-07-28"
const CELL_TIMEOUT_MS = 6 * 60_000
// The per-server `timeout` is 2 s; allow for delivery and process scheduling.
const TIMEOUT_WINDOW_MS = [1500, 6000]

const CELLS = {
	"modern-stdio": { era: "modern", type: "stdio", kind: "call" },
	"modern-http": { era: "modern", type: "streamable-http", kind: "call" },
	"legacy-stdio": { era: "legacy", type: "stdio", kind: "call" },
	"legacy-http": { era: "legacy", type: "streamable-http", kind: "call" },
	"legacy-sse": { era: "legacy", type: "sse", kind: "call" },
	"timeout-modern-http": { era: "modern", type: "streamable-http", kind: "timeout" },
	"timeout-modern-stdio": { era: "modern", type: "stdio", kind: "timeout" },
	"config-edits": { era: "legacy", type: "stdio", kind: "config-edits" },
}

function fail(message) {
	console.error(`run-direct-use: ${message}`)
	process.exit(2)
}

function parseCommandLine(argv) {
	const options = { cells: [], skipBuild: false, inSlot: false }

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]

		if (arg === "--cell") options.cells.push(...(argv[++i] ?? "").split(","))
		else if (arg === "--expect") options.expect = argv[++i]
		else if (arg === "--skip-build") options.skipBuild = true
		else if (arg === "--in-slot") options.inSlot = true
		else if (arg.startsWith("--") || options.evidence) fail(`unexpected argument: ${arg}`)
		else options.evidence = resolve(arg)
	}

	if (!options.evidence)
		fail("usage: run-direct-use.mjs <evidence-dir> [--cell name[,name]] [--expect baseline|after]")

	options.expect ??= basename(options.evidence)

	if (!["baseline", "after"].includes(options.expect)) {
		fail("pass --expect baseline|after (it is inferred only from a directory with one of those names)")
	}

	if (options.cells.length === 0) options.cells = Object.keys(CELLS)

	for (const cell of options.cells) {
		if (!CELLS[cell]) fail(`unknown cell "${cell}"; cells: ${Object.keys(CELLS).join(", ")}`)
	}

	return options
}

const redact = (text) => (KEY ? text.split(KEY).join("<redacted>") : text)
const nonce = () => `nonce-${randomBytes(6).toString("hex")}`

async function waitUntil(condition, timeoutMs) {
	const deadline = Date.now() + timeoutMs

	while (Date.now() < deadline) {
		const value = condition()

		if (value) return value

		await sleep(200)
	}

	return condition()
}

function isAlive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

async function startHttpFixture(era, wireLog) {
	const child = spawn(process.execPath, [join(HERE, `${era}-server.mjs`), "--transport", "http", "--log", wireLog], {
		stdio: ["ignore", "pipe", "inherit"],
	})

	const port = await new Promise((resolvePort, reject) => {
		const timer = setTimeout(() => reject(new Error("fixture server did not report a port")), 15_000)

		createInterface({ input: child.stdout }).once("line", (line) => {
			clearTimeout(timer)
			resolvePort(JSON.parse(line).port)
		})

		child.once("exit", (code) => reject(new Error(`fixture server exited with code ${code}`)))
	})

	const stop = async () => {
		if (child.exitCode !== null || child.signalCode !== null) return

		const exited = new Promise((done) => child.once("exit", done))
		child.kill("SIGTERM")
		await exited
	}

	return { port, stop }
}

function startCli({ dir, workspace, prompt, preload, timeoutMs = CELL_TIMEOUT_MS }) {
	const args = [
		...(preload ? ["--require", preload] : []),
		CLI,
		"--print",
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--exit-on-error",
		...(prompt === undefined ? ["--stdin-prompt-stream"] : ["--oneshot"]),
		"--workspace",
		workspace,
		"--extension",
		EXTENSION,
		"--provider",
		"openrouter",
		"--model",
		MODEL,
		"--reasoning-effort",
		"disabled",
		// Ask mode has the MCP tools but cannot run commands or edit files.
		"--mode",
		"ask",
		...(prompt === undefined ? [] : [prompt]),
	]

	const ripgreprc = join(homedir(), ".claude/ripgreprc")
	const env = { ...process.env }

	if (!env.RIPGREP_CONFIG_PATH && existsSync(ripgreprc)) env.RIPGREP_CONFIG_PATH = ripgreprc

	const child = spawn(process.execPath, args, {
		cwd: CLI_DIR,
		env,
		stdio: [prompt === undefined ? "pipe" : "ignore", "pipe", "pipe"],
	})

	const events = []
	let stderr = ""

	createInterface({ input: child.stdout }).on("line", (raw) => {
		const line = redact(raw)
		appendFileSync(join(dir, "transcript.jsonl"), line + "\n")

		try {
			const event = { at: Date.now(), ...JSON.parse(line) }
			events.push(event)
			appendFileSync(join(dir, "timeline.jsonl"), JSON.stringify(event) + "\n")
		} catch {
			// Not a JSON event; it stays in transcript.jsonl.
		}
	})

	child.stderr.on("data", (data) => (stderr += data))

	let timedOut = false
	let killTimer
	const timer = setTimeout(() => {
		timedOut = true
		child.kill("SIGTERM")
		killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000)
	}, timeoutMs)

	const done = new Promise((finished) => {
		child.once("close", (code, signal) => {
			clearTimeout(timer)
			clearTimeout(killTimer)
			writeFileSync(join(dir, "stderr.log"), redact(stderr))
			finished({ code, signal, timedOut })
		})
	})

	const send = (command) => {
		if (child.stdin?.writable) child.stdin.write(JSON.stringify(command) + "\n")
	}

	return { events, done, send, running: () => child.exitCode === null && child.signalCode === null }
}

// ---------------------------------------------------------------------------
// Reading the evidence
// ---------------------------------------------------------------------------

function readWire(wireLog) {
	if (!existsSync(wireLog)) return []

	return readFileSync(wireLog, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

const inbound = (wire) => wire.filter((record) => typeof record.message?.method === "string")
const received = (wire, method) => inbound(wire).filter((record) => record.message.method === method)
const toolCalls = (wire, name) => received(wire, "tools/call").filter((r) => r.message.params?.name === name)
const echoCalls = (wire, text) => toolCalls(wire, "echo").filter((r) => r.message.params.arguments?.text === text)

const mcpOutputs = (events) =>
	events.filter((e) => e.type === "tool_result" && e.subtype === "mcp").map((e) => String(e.tool_result?.output))

const check = (name, ok, detail) => ({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })

function modernMetaCheck(records) {
	const requests = records.filter((r) => r.message.id !== undefined)
	const bad = requests.filter((r) => {
		const meta = r.message.params?._meta
		return !(
			meta?.["io.modelcontextprotocol/protocolVersion"] === PROTOCOL &&
			meta["io.modelcontextprotocol/clientCapabilities"] &&
			meta["io.modelcontextprotocol/clientInfo"]?.name === "Roo Code"
		)
	})

	return check(
		`every request carries the ${PROTOCOL} _meta envelope with clientInfo "Roo Code"`,
		requests.length > 0 && bad.length === 0,
		{ requests: requests.length, without: bad.map((r) => r.message.method) },
	)
}

function modernStdioChecks(wire) {
	const sessionPid = received(wire, "tools/call")[0]?.pid

	return [
		check("no initialize", received(wire, "initialize").length === 0),
		check(
			"a sibling process received server/discover",
			sessionPid !== undefined && received(wire, "server/discover").some((r) => r.pid !== sessionPid),
		),
		modernMetaCheck(inbound(wire).filter((r) => r.pid === sessionPid)),
	]
}

function modernHttpChecks(wire) {
	const http = wire.filter((r) => r.event === "http")
	const requests = inbound(wire).filter((r) => r.message.id !== undefined)
	const named = requests.filter((r) => ["tools/call", "resources/read"].includes(r.message.method))
	const responses = wire.filter((r) => r.event === "http-response")

	return [
		check("no initialize", received(wire, "initialize").length === 0),
		check("POST only (no GET or DELETE)", http.length > 0 && http.every((r) => r.method === "POST"), {
			methods: [...new Set(http.map((r) => r.method))],
		}),
		check(
			`requests carry MCP-Protocol-Version ${PROTOCOL} and a matching Mcp-Method`,
			requests.length > 0 &&
				requests.every(
					(r) =>
						r.headers["mcp-protocol-version"] === PROTOCOL && r.headers["mcp-method"] === r.message.method,
				),
		),
		check(
			"tools/call and resources/read carry Mcp-Name",
			named.length > 0 && named.every((r) => r.headers["mcp-name"]),
		),
		check(
			"no Mcp-Session-Id in either direction",
			http.length > 0 && [...http, ...responses].every((r) => !r.headers["mcp-session-id"]),
		),
		modernMetaCheck(inbound(wire)),
	]
}

function legacyChecks(type, wire, expect) {
	const methods = inbound(wire).map((r) => r.message.method)
	const initialize = methods.indexOf("initialize")
	const discover = methods.indexOf("server/discover")
	const checks = [
		check("initialize received", initialize !== -1),
		check("notifications/initialized received", methods.includes("notifications/initialized")),
	]

	if (type === "sse") {
		const http = wire.filter((r) => r.event === "http")

		checks.push(
			check("no server/discover probe", discover === -1),
			check(
				"HTTP+SSE was used (GET /sse, POST /messages)",
				http.some((r) => r.method === "GET" && r.url === "/sse") &&
					http.some((r) => r.method === "POST" && r.url.startsWith("/messages")),
			),
		)
	} else if (expect === "baseline") {
		checks.push(check("no server/discover probe (baseline client)", discover === -1))
	} else {
		checks.push(check("server/discover probe, then initialize", discover !== -1 && discover < initialize))

		if (type === "streamable-http") {
			const reply = wire.find((r) => r.event === "http-response" && r.rpcMethod === "server/discover")
			checks.push(check("the probe was rejected", reply?.status >= 400, { status: reply?.status }))
		}
	}

	return checks
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

const echoPrompt = (text) =>
	`Use the MCP server named "fixture". First call its tool "echo" with the argument text set to exactly "${text}". ` +
	`Then read the resource "${RESOURCE_URI}" from the same server. Then finish, repeating both results. ` +
	`Do not use other tools and do not ask questions. If the server is unavailable, say so and finish.`

const slowPrompt =
	`Use the MCP server named "fixture". Call its tool "slow" exactly once, with no arguments. ` +
	`Whether it succeeds or fails, do not call it again: finish and report what happened. ` +
	`Do not use other tools and do not ask questions. If the server is unavailable, say so and finish.`

function writeConfig(workspace, dir, server) {
	// Tool calls are auto-approved only for tools listed in alwaysAllow; without it the CLI waits forever.
	const servers = server ? { fixture: { ...server, alwaysAllow: ["echo", "slow"] } } : {}
	const text = JSON.stringify({ mcpServers: servers }, null, 2)
	writeFileSync(join(workspace, ".roo/mcp.json"), text)
	appendFileSync(join(dir, "mcp.json.history"), text + "\n")
}

const stdioServer = (era, wireLog, tag) => ({
	command: process.execPath,
	args: [join(HERE, `${era}-server.mjs`), "--transport", "stdio", "--log", wireLog, ...(tag ? ["--tag", tag] : [])],
})

async function runPromptCell(cell, { dir, workspace, wireLog, expect }) {
	const { era, type, kind } = CELLS[cell]
	const text = nonce()
	let fixture

	try {
		if (type === "stdio") {
			writeConfig(workspace, dir, { ...stdioServer(era, wireLog), ...(kind === "timeout" && { timeout: 2 }) })
		} else {
			fixture = await startHttpFixture(era, wireLog)
			writeConfig(workspace, dir, {
				type,
				url: `http://127.0.0.1:${fixture.port}/${type === "sse" ? "sse" : "mcp"}`,
				...(kind === "timeout" && { timeout: 2 }),
			})
		}

		const cli = startCli({ dir, workspace, prompt: kind === "timeout" ? slowPrompt : echoPrompt(text) })
		const exit = await cli.done
		const wire = readWire(wireLog)
		const outputs = mcpOutputs(cli.events)
		const completed = cli.events.some((e) => e.type === "result")
		const checks = [check("the CLI exited 0 with a result", exit.code === 0 && completed, exit)]

		if (kind === "call") {
			checks.push(
				check("the server received echo with the nonce", echoCalls(wire, text).length > 0, { nonce: text }),
				check(
					"the nonce is in an MCP tool result",
					outputs.some((o) => o.includes(text)),
				),
				check("the server received resources/read", received(wire, "resources/read").length > 0),
				check(
					"the resource text is in an MCP result",
					outputs.some((o) => o.includes(RESOURCE_TEXT)),
				),
			)
		} else {
			checks.push(...timeoutChecks(type, wire, cli.events))
		}

		if (era === "legacy") checks.push(...legacyChecks(type, wire, expect))
		else if (kind === "timeout") checks.push(modernMetaCheck(toolCalls(wire, "slow")))
		else checks.push(...(type === "stdio" ? modernStdioChecks(wire) : modernHttpChecks(wire)))

		// What a baseline modern cell must look like: the pre-upgrade client tried to
		// connect, was refused, and no tool was ever called. A crashed CLI is not that.
		const refused =
			completed &&
			received(wire, "initialize").some((r) => r.message.params?.clientInfo?.name === "Roo Code") &&
			received(wire, "tools/call").length === 0

		return { checks, refused }
	} finally {
		await fixture?.stop()
	}
}

function timeoutChecks(type, wire, events) {
	const call = toolCalls(wire, "slow")[0]
	const error = events.find((e) => e.type === "error" && /timed? ?out|timeout/i.test(e.content ?? ""))
	const after = (ts) => (call && ts !== undefined ? ts - call.ts : undefined)
	const inWindow = (ms) => ms >= TIMEOUT_WINDOW_MS[0] && ms <= TIMEOUT_WINDOW_MS[1]
	const cancelled = received(wire, "notifications/cancelled").find(
		(r) => r.message.params?.requestId === call?.message.id,
	)
	const checks = [
		check("the server received the slow call", call),
		check("a timeout tool error about 2 s after the call", inWindow(after(error?.at)), {
			afterMs: after(error?.at),
			error: error?.content,
		}),
		check("no slow result reached the agent", !mcpOutputs(events).some((o) => o.includes("slow done"))),
	]

	if (type === "stdio") {
		checks.push(
			check("notifications/cancelled for the call", inWindow(after(cancelled?.ts)), {
				afterMs: after(cancelled?.ts),
			}),
		)
	} else {
		const closed = wire.find((r) => r.event === "client-closed" && r.rpcId === call?.message.id && call)

		checks.push(
			check("the client closed the request stream", inWindow(after(closed?.ts)), { afterMs: after(closed?.ts) }),
			check("no notifications/cancelled POST", received(wire, "notifications/cancelled").length === 0),
		)
	}

	return checks
}

/** Edits mcp.json while one CLI session stays open. Stops at the first step that fails. */
async function runConfigEdits({ dir, workspace, wireLog, expect }) {
	const server = (tag) => stdioServer("legacy", wireLog, tag)
	const checks = []
	const step = (name, ok, detail) => {
		checks.push(check(name, ok, detail))
		console.log(`    ${ok ? "ok  " : "FAIL"} ${name}`)

		if (!ok) throw new Error("step failed")
	}

	const starts = () => readWire(wireLog).filter((r) => r.event === "start")
	// The process that serves a session is the one that was asked for its tools.
	const sessionPid = (tag, except = []) =>
		received(readWire(wireLog), "tools/list").find(
			(r) =>
				!except.includes(r.pid) &&
				starts().some((s) => s.pid === r.pid && s.argv.includes("--tag") && s.argv.includes(tag)),
		)?.pid

	writeConfig(workspace, dir, server("first"))
	const cli = startCli({
		dir,
		workspace,
		preload: join(HERE, "watch-files.cjs"),
		timeoutMs: 10 * 60_000,
	})
	const resultWith = (text) => () => mcpOutputs(cli.events).some((o) => o.includes(text)) || !cli.running()
	const sawOutput = (text) => mcpOutputs(cli.events).some((o) => o.includes(text))
	const completions = () => cli.events.filter((e) => e.type === "result").length

	try {
		const first = nonce()
		cli.send({ command: "start", requestId: "first", prompt: echoPrompt(first) })
		await waitUntil(() => completions() >= 1 || !cli.running(), 180_000)
		step("connected: echo and resource results reach the agent", sawOutput(first) && sawOutput(RESOURCE_TEXT))
		const pid1 = echoCalls(readWire(wireLog), first)[0]?.pid
		step("the server process is identified", pid1)

		writeConfig(workspace, dir, server("second"))
		const pid2 = await waitUntil(() => sessionPid("second"), 30_000)
		step("changed args: a new process is connected", pid2)
		step("changed args: the old process exited", await waitUntil(() => !isAlive(pid1), 15_000), { pid: pid1 })

		const second = nonce()
		cli.send({
			command: "message",
			requestId: "second",
			prompt: `Now call the "echo" tool of the "fixture" server with text set to exactly "${second}", then finish.`,
		})
		await waitUntil(resultWith(second), 180_000)
		step(
			"changed args: the new process serves the next call",
			sawOutput(second) && echoCalls(readWire(wireLog), second)[0]?.pid === pid2,
		)
		await waitUntil(() => completions() >= 2 || !cli.running(), 60_000)

		let startCount = starts().length
		writeConfig(workspace, dir, { ...server("second"), disabled: true })
		step("disabled: the process exited", await waitUntil(() => !isAlive(pid2), 15_000), { pid: pid2 })
		await sleep(3000)
		step("disabled: no new process", starts().length === startCount)

		writeConfig(workspace, dir, server("second"))
		const pid3 = await waitUntil(() => sessionPid("second", [pid2]), 30_000)
		step("re-enabled: a new process is connected", pid3)

		startCount = starts().length
		writeConfig(workspace, dir, undefined)
		step("removed: the process exited", await waitUntil(() => !isAlive(pid3), 15_000), { pid: pid3 })
		await sleep(3000)
		step("removed: no new process", starts().length === startCount)

		cli.send({ command: "shutdown", requestId: "shutdown" })
		const exit = await cli.done
		step("the CLI session exited 0", exit.code === 0, exit)
	} catch (error) {
		if (error.message !== "step failed") checks.push(check("config edits ran", false, String(error)))
	} finally {
		cli.send({ command: "shutdown", requestId: "cleanup" })
		await cli.done
	}

	// The connection era must match the phase, as in the legacy stdio cell.
	checks.push(...legacyChecks("stdio", readWire(wireLog), expect))

	return { checks, refused: false }
}

async function runCell(cell, options) {
	const dir = join(options.evidence, cell)
	rmSync(dir, { recursive: true, force: true })
	mkdirSync(dir, { recursive: true })

	const workspace = mkdtempSync(join(tmpdir(), "roo-mcp-direct-"))
	mkdirSync(join(workspace, ".roo"))

	const wireLog = join(dir, "wire.jsonl")
	const context = { dir, workspace, wireLog, expect: options.expect }
	let outcome

	try {
		outcome =
			CELLS[cell].kind === "config-edits" ? await runConfigEdits(context) : await runPromptCell(cell, context)
	} catch (error) {
		outcome = { checks: [check("the cell could be exercised", false, redact(String(error?.stack ?? error)))] }
	} finally {
		rmSync(workspace, { recursive: true, force: true })
	}

	// Stdio servers must be gone once the CLI is; stop any this cell left behind.
	const pids = [...new Set(readWire(wireLog).map((r) => r.pid))]
	await waitUntil(() => !pids.some(isAlive), 5000)
	const left = pids.filter(isAlive)
	outcome.checks.push(check("no fixture process left running", left.length === 0, { left }))

	for (const pid of left) process.kill(pid, "SIGKILL")

	const passed = outcome.checks.every((c) => c.ok)
	const expectRefused = options.expect === "baseline" && CELLS[cell].era === "modern"
	const asExpected = expectRefused ? !passed && outcome.refused : passed
	const result = {
		cell,
		expect: options.expect,
		model: MODEL,
		finishedAt: new Date().toISOString(),
		result: passed ? "PASS" : "FAIL",
		expected: expectRefused ? "FAIL (server refuses the old handshake)" : "PASS",
		asExpected,
		checks: outcome.checks,
	}

	writeFileSync(join(dir, "result.json"), redact(JSON.stringify(result, null, 2)) + "\n")

	return result
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

// heavy.sh exports JOBS=2, so this tells whether a slot is already held. Taking a
// second slot from inside one could deadlock.
const holdsSlot = (options) => options.inSlot || process.env.JOBS === "2"

function build(options) {
	for (const [task, filter] of [
		["bundle", "roo-cline"],
		["build", "@roo-code/cli"],
	]) {
		const turbo = ["pnpm", "exec", "turbo", task, `--filter=${filter}`, "--concurrency=2"]
		turbo.push("--log-order", "grouped", "--output-logs", "new-only")

		const [command, ...args] = !holdsSlot(options) && existsSync(HEAVY) ? [HEAVY, ...turbo] : turbo
		const { status } = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" })

		if (status !== 0) fail(`turbo ${task} --filter=${filter} failed with exit code ${status}`)
	}
}

const options = parseCommandLine(process.argv.slice(2))

if (!KEY) fail("OPENROUTER_API_KEY is not set; run this through dotenvx (see README.md)")

if (!options.skipBuild) build(options)

for (const file of [CLI, join(EXTENSION, "extension.js")]) {
	if (!existsSync(file)) fail(`not built: ${file}`)
}

if (!holdsSlot(options)) {
	if (existsSync(HEAVY)) {
		const self = [fileURLToPath(import.meta.url), ...process.argv.slice(2), "--skip-build", "--in-slot"]
		process.exit(spawnSync(HEAVY, ["node", ...self], { stdio: "inherit" }).status ?? 2)
	}

	console.log(`run-direct-use: ${HEAVY} not found; running without the shared host queue`)
}

mkdirSync(options.evidence, { recursive: true })

const results = []

for (const cell of options.cells) {
	console.log(`\n== ${cell}`)
	const result = await runCell(cell, options)
	results.push(result)

	console.log(`${result.result}  ${cell}${result.asExpected ? "" : "  (NOT what this phase expects)"}`)

	for (const c of result.checks.filter((c) => !c.ok)) {
		console.log(`    failed: ${c.name}${c.detail ? ` ${redact(JSON.stringify(c.detail))}` : ""}`)
	}
}

const summary = [
	`Direct use, ${options.expect}, model ${MODEL}, ${new Date().toISOString()}`,
	"",
	"| Cell | Result | Expected | As expected | Failed checks |",
	"|---|---|---|---|---|",
	...results.map(
		(r) =>
			`| ${r.cell} | ${r.result} | ${r.expected} | ${r.asExpected ? "yes" : "NO"} | ` +
			`${r.checks
				.filter((c) => !c.ok)
				.map((c) => c.name)
				.join("; ")} |`,
	),
].join("\n")

const partial = options.cells.length < Object.keys(CELLS).length
const name = partial ? `summary-${options.cells.join("+")}.md` : "summary.md"

writeFileSync(join(options.evidence, name), summary + "\n")
console.log(`\n${summary}\n\nEvidence: ${options.evidence}`)

process.exit(results.every((r) => r.asExpected) ? 0 : 1)
