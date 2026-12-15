#!/usr/bin/env node
// Direct-use matrix: the real CLI (apps/cli), hosting the locally built extension
// bundle (src/dist), talking to real fixture MCP servers with a real model.
//
// RUN FROM THE REPOSITORY ROOT. SHARED is the folder that holds heavy.sh.
//
//   export SHARED=/Users/b.c.nims/dev/content/mcp/oss-materials/Roo-Code-MCP/.claude/worktrees/_shared
//
//   # baseline (unmodified client), whole matrix, builds first:
//   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs --phase baseline --out mcp-evidence/baseline
//   # after the migration:
//   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs --phase after --out mcp-evidence/after
//
//   # one cell (or a comma list), reusing the bundle already built:
//   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs --phase after --out mcp-evidence/after --skip-build --cells modern-stdio
//
// Cells: modern-stdio, modern-http, legacy-stdio, legacy-http, legacy-sse,
//        timeout-modern-http, timeout-modern-stdio, config-edits (modern stdio
//        fixture), config-edits-legacy (legacy stdio fixture; gives the
//        baseline something to compare with).
//
// Other flags: --model <openrouter id> (default openai/gpt-4.1), --shared <dir>.
//
// Do NOT wrap this script in heavy.sh: it calls heavy.sh itself for the build
// and for every CLI invocation (wrapping it would hold one of the two slots while
// waiting for another). A call can queue for a long time; run it in the
// background. The model key is read by dotenvx from apps/vscode-e2e/.env.local.
//
// Each cell writes <out>/<cell>/: verdict.json, transcript.jsonl (CLI
// stream-json), wire.jsonl (fixture), server-state.jsonl (what the MCP view
// would be sent), cli-stderr.log, mcp.json. <out>/summary.json collects results.
//
// verdict.json keeps three blocks apart: `transcript`, `serverState` and `wire`
// (the table in PLAN.md "Verification", which describes the MIGRATED client).
// With --phase after, a cell passes only if all three pass. With --phase
// baseline, `wire` is evaluated and recorded but does not decide the result.
// Expected at baseline: legacy cells pass, modern and timeout cells fail to
// connect. Exit code: 0 all selected cells passed, 1 otherwise, 2 bad usage.
//
// HOW THE CLI STAYS OPEN (config-edits). `--print --stdin-prompt-stream
// --output-format stream-json` keeps one process, and one McpHub, alive while
// stdin is open; it takes NDJSON commands start|message|cancel|ping|shutdown, and
// the hub connects at activation, before any command. But the CLI cannot notice
// config edits by itself: vscode-shim's FileSystemWatcher never fires, and no
// stdin command reaches the hub. The closest faithful alternative is used:
// cli-preload.cjs supplies a polling watcher for .roo/mcp.json only, so the
// hub's own change handling runs. This therefore does NOT show that VS Code's
// watcher reaches the hub; that needs VS Code (e2e run, manual checklist).
import { execFileSync, spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../../..")
const CLI = path.join(ROOT, "apps/cli/dist/index.js")
const BUNDLE = path.join(ROOT, "src/dist/extension.js")
const ENV_FILE = path.join(ROOT, "apps/vscode-e2e/.env.local")
const RIPGREP_CONFIG_PATH = "/Users/b.c.nims/.claude/ripgreprc"
const SERVER_NAME = "fixture"
const RESOURCE_URI = "fixture://greeting"
const RESOURCE_TEXT = "FIXTURE-RESOURCE-TEXT"
const CELL_TIMEOUT_MS = 5 * 60_000
const TIMEOUT_SECONDS = 2
const SLOW_SECONDS = 10

const MATRIX = {
	"modern-stdio": { server: "modern", transport: "stdio", kind: "call" },
	"modern-http": { server: "modern", transport: "http", kind: "call" },
	"legacy-stdio": { server: "legacy", transport: "stdio", kind: "call" },
	"legacy-http": { server: "legacy", transport: "http", kind: "call" },
	"legacy-sse": { server: "legacy", transport: "sse", kind: "call" },
	"timeout-modern-http": { server: "modern", transport: "http", kind: "timeout" },
	"timeout-modern-stdio": { server: "modern", transport: "stdio", kind: "timeout" },
	"config-edits": { server: "modern", transport: "stdio", kind: "edits" },
	"config-edits-legacy": { server: "legacy", transport: "stdio", kind: "edits" },
}

function usage(message) {
	console.error(`run-direct-use: ${message}\nSee the header comment of ${fileURLToPath(import.meta.url)}`)
	process.exit(2)
}

const { values: flags } = parseArgs({
	options: {
		out: { type: "string" },
		phase: { type: "string" },
		cells: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		model: { type: "string", default: "openai/gpt-4.1" },
		shared: { type: "string", default: process.env.SHARED },
	},
})
if (!flags.out) usage("--out <dir> is required")
if (!["baseline", "after"].includes(flags.phase)) usage("--phase baseline|after is required")
if (!flags.shared) usage("set SHARED or pass --shared <dir with heavy.sh>")
const HEAVY = path.join(path.resolve(flags.shared), "heavy.sh")
if (!fs.existsSync(HEAVY)) usage(`no heavy.sh at ${HEAVY}`)
const cells = flags.cells ? flags.cells.split(",") : Object.keys(MATRIX)
for (const cell of cells) if (!MATRIX[cell]) usage(`unknown cell "${cell}" (${Object.keys(MATRIX).join(", ")})`)
const OUT = path.resolve(flags.out)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const redact = (text) => text.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
const childEnv = () => {
	const env = { ...process.env, RIPGREP_CONFIG_PATH, USE_BUILTIN_RIPGREP: "0" }
	delete env.NODE_ENV // the hub skips its config watchers under NODE_ENV=test
	return env
}

function readJsonl(file) {
	if (!fs.existsSync(file)) return []
	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.flatMap((line) => {
			try {
				return line.trim() ? [JSON.parse(line)] : []
			} catch {
				return []
			}
		})
}

function alive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function until(condition, timeoutMs = 20_000) {
	const end = Date.now() + timeoutMs
	for (;;) {
		const value = condition()
		if (value) return value
		if (Date.now() > end) return undefined
		await sleep(200)
	}
}

const check = (name, pass, detail) => ({ name, pass: Boolean(pass), ...(detail === undefined ? {} : { detail }) })
const block = (checks) => ({ pass: checks.every((c) => c.pass), checks })

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

/** Starts an HTTP/SSE fixture and resolves with the URL it reports. */
async function startFixtureServer(cell, wire) {
	const script = path.join(HERE, `${cell.server}-server.mjs`)
	const child = spawn(process.execPath, [script, "--transport", cell.transport, "--log", wire], {
		stdio: ["ignore", "pipe", "inherit"],
	})
	let out = ""
	child.stdout.on("data", (chunk) => (out += chunk))
	const line = await until(() => out.includes("\n") && out.split("\n")[0])
	if (!line) {
		child.kill()
		throw new Error(`${cell.server} ${cell.transport} fixture did not report a port`)
	}
	return { url: JSON.parse(line).url, stop: () => child.kill("SIGTERM") }
}

/**
 * Starts the CLI through heavy.sh and dotenvx, inside `workspace`, with an empty
 * HOME so no settings, rules or MCP servers of the user's reach the run.
 * The clock starts when the command leaves heavy.sh's queue.
 */
function startCli({ cellDir, workspace, home, args, watch }) {
	const started = path.join(home, ".started")
	const inner = 'touch "$1" && cd "$2" && export HOME="$3" && shift 3 && exec "$@"'
	const command = [
		...["npx", "dotenvx", "run", "-f", ENV_FILE, "--"],
		...["sh", "-c", inner, "sh", started, workspace, home],
		...[process.execPath, "--require", path.join(HERE, "cli-preload.cjs"), CLI],
		...["--print", "--ephemeral", "--output-format", "stream-json"],
		...["--provider", "openrouter", "--model", flags.model, "--mode", "code", "--workspace", workspace],
		...args,
	]
	const child = spawn(HEAVY, command, {
		cwd: ROOT,
		detached: true, // own process group, so a hung run can be stopped as a whole
		env: {
			...childEnv(),
			MCP_HARNESS_STATE_LOG: path.join(cellDir, "server-state.jsonl"),
			MCP_HARNESS_WATCH: watch ? "1" : "0",
		},
	})
	const run = { child, stdout: "", stderr: "", exit: undefined, timedOut: false }
	child.stdout.on("data", (chunk) => (run.stdout += chunk))
	child.stderr.on("data", (chunk) => (run.stderr += chunk))
	const kill = (signal) => {
		try {
			process.kill(-child.pid, signal)
		} catch {
			// already gone
		}
	}
	let deadline
	const poll = setInterval(() => {
		if (!deadline && fs.existsSync(started)) deadline = Date.now() + CELL_TIMEOUT_MS
		if (deadline && Date.now() > deadline) {
			run.timedOut = true
			kill("SIGKILL")
		}
	}, 500)
	const onSignal = () => kill("SIGTERM")
	process.once("SIGINT", onSignal)
	process.once("SIGTERM", onSignal)
	run.done = new Promise((resolve) => {
		child.on("close", (code, signal) => {
			clearInterval(poll)
			process.off("SIGINT", onSignal)
			process.off("SIGTERM", onSignal)
			run.exit = { code, signal }
			fs.writeFileSync(path.join(cellDir, "transcript.jsonl"), redact(run.stdout))
			fs.writeFileSync(path.join(cellDir, "cli-stderr.log"), redact(run.stderr))
			resolve(run)
		})
	})
	run.started = () => until(() => run.exit || fs.existsSync(started), 2 ** 31)
	run.events = () =>
		run.stdout.split("\n").flatMap((line) => {
			try {
				return [JSON.parse(line)]
			} catch {
				return []
			}
		})
	run.send = (command) => child.stdin.write(JSON.stringify(command) + "\n")
	run.kill = kill
	return run
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const mcpResults = (events) =>
	events
		.filter((e) => e.type === "tool_result" && e.subtype === "mcp")
		.map((e) => String(e.tool_result?.output ?? e.content ?? ""))

/** What the MCP view shows for a connected server (last state seen with it connected). */
function serverStateChecks(states) {
	const server = states
		.flatMap((s) => s.servers)
		.filter((s) => s.name === SERVER_NAME && s.status === "connected" && s.tools)
		.at(-1)
	return block([
		check("connected", server, states.at(-1)?.servers.find((s) => s.name === SERVER_NAME)?.error),
		check("instructions shown", server?.instructions?.includes("FIXTURE-INSTRUCTIONS")),
		check(
			"tools echo and slow listed",
			["echo", "slow"].every((n) => server?.tools?.some((t) => t.name === n)),
		),
		check(
			"resource listed",
			server?.resources?.some((r) => r.uri === RESOURCE_URI),
		),
		check(
			"resource template listed",
			server?.resourceTemplates?.some((r) => r.uriTemplate === "fixture://items/{id}"),
		),
	])
}

const requests = (wire) => wire.filter((r) => r.kind === "message" && r.method && r.id !== undefined)
const messages = (wire, method) => wire.filter((r) => r.kind === "message" && r.method === method)

function modernMetaChecks(records) {
	const bad = records.filter(
		(r) =>
			r.meta?.["io.modelcontextprotocol/protocolVersion"] !== "2026-07-28" ||
			!r.meta?.["io.modelcontextprotocol/clientCapabilities"] ||
			r.meta?.["io.modelcontextprotocol/clientInfo"]?.name !== "Roo Code",
	)
	return check(
		"every session request carries _meta (2026-07-28, clientCapabilities, clientInfo.name Roo Code)",
		records.length > 0 && bad.length === 0,
		{ requests: records.length, without: bad.map((r) => r.method) },
	)
}

function callWireChecks(id, wire) {
	const http = wire.filter((r) => r.kind === "http")
	const noInitialize = check("no initialize", messages(wire, "initialize").length === 0)
	const firstTs = (method) => messages(wire, method)[0]?.ts
	const probeThenInitialize = [
		check("server/discover probe", firstTs("server/discover")),
		check("then initialize", firstTs("initialize") >= firstTs("server/discover")),
	]

	if (id === "modern-stdio") {
		const sessionPids = new Set(messages(wire, "tools/call").map((r) => r.pid))
		const probePids = messages(wire, "server/discover").map((r) => r.pid)
		return [
			check(
				"a sibling process receives server/discover",
				probePids.some((pid) => !sessionPids.has(pid)),
				{
					probePids,
					sessionPids: [...sessionPids],
				},
			),
			modernMetaChecks(requests(wire).filter((r) => sessionPids.has(r.pid))),
			noInitialize,
		]
	}
	if (id === "modern-http") {
		const byRequest = new Map(wire.filter((r) => r.kind === "message").map((r) => [r.request, r]))
		const badHeaders = http.filter((h) => {
			const body = byRequest.get(h.request)
			const needsName = ["tools/call", "resources/read", "prompts/get"].includes(body?.method)
			return (
				h.headers["mcp-protocol-version"] !== "2026-07-28" ||
				h.headers["mcp-method"] !== body?.method ||
				(needsName && !h.headers["mcp-name"])
			)
		})
		return [
			check("POST only (no GET or DELETE)", http.length > 0 && http.every((h) => h.httpMethod === "POST")),
			check("MCP-Protocol-Version, Mcp-Method, Mcp-Name headers", http.length > 0 && badHeaders.length === 0, {
				bad: badHeaders.map((h) => h.headers),
			}),
			check("no Mcp-Session-Id", !http.some((h) => "mcp-session-id" in h.headers)),
			modernMetaChecks(requests(wire)),
			noInitialize,
		]
	}
	if (id === "legacy-stdio") {
		return [...probeThenInitialize, check("notifications/initialized", firstTs("notifications/initialized"))]
	}
	if (id === "legacy-http") {
		const probe = messages(wire, "server/discover")[0]
		const answer = wire.find((r) => r.kind === "http-response" && probe && r.request === probe.request)
		return [...probeThenInitialize, check("probe rejected", answer?.status >= 400, { status: answer?.status })]
	}
	return [
		check("initialize", firstTs("initialize")),
		check("no server/discover probe", messages(wire, "server/discover").length === 0),
	]
}

function timeoutWireChecks(cell, wire) {
	const call = messages(wire, "tools/call").find((r) => r.message.params?.name === "slow")
	const cancelled = messages(wire, "notifications/cancelled")
	const end =
		cell.transport === "http"
			? wire.find((r) => r.kind === "client-closed" && call && r.request === call.request)
			: cancelled.find((r) => r.message.params?.requestId === call?.id)
	const seconds = call && end ? (end.ts - call.ts) / 1000 : undefined
	const near = seconds >= TIMEOUT_SECONDS - 0.5 && seconds <= TIMEOUT_SECONDS + 2
	return cell.transport === "http"
		? [
				check("slow was called", call),
				check("client closed the request stream after ~2 s", end && near, { seconds }),
				check("no notifications/cancelled POST", cancelled.length === 0),
			]
		: [check("slow was called", call), check("notifications/cancelled after ~2 s", end && near, { seconds })]
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

async function callCell(cell, ctx) {
	const { id, cellDir, workspace, home, wire } = ctx
	const nonce = `nonce-${randomUUID()}`
	const prompt =
		cell.kind === "call"
			? `Use the MCP server named "${SERVER_NAME}". First call its echo tool with the text "${nonce}". Then read its resource "${RESOURCE_URI}". Then finish with attempt_completion, quoting both results. Do not use any other tool.`
			: `Call the slow tool of the MCP server named "${SERVER_NAME}" exactly once with seconds set to ${SLOW_SECONDS}. Whatever happens, do not retry: finish with attempt_completion and quote the result or error verbatim.`
	const run = startCli({ cellDir, workspace, home, args: ["--oneshot", prompt] })
	run.child.stdin.end()
	await run.done
	const events = run.events()
	const results = mcpResults(events)
	const exited = check("CLI exited 0 in time", run.exit.code === 0 && !run.timedOut, {
		...run.exit,
		timedOut: run.timedOut,
	})
	const wireRecords = readJsonl(wire)
	let transcript
	if (cell.kind === "call") {
		transcript = block([
			exited,
			check(
				"echo tool result holds the nonce",
				results.some((r) => r.includes(`echo: ${nonce}`)),
				{ nonce },
			),
			check(
				"resource text read",
				results.some((r) => r.includes(RESOURCE_TEXT)),
			),
		])
	} else {
		const failures = events
			.filter((e) => e.type === "error" || e.type === "tool_result")
			.map((e) => JSON.stringify(e))
		transcript = block([
			exited,
			check(
				"tool call ended in a timeout error",
				failures.some((f) => /timed out|timeout/i.test(f)),
				{
					errors: failures.filter((f) => /error/i.test(f)).slice(0, 3),
				},
			),
			check("slow result never delivered", !results.some((r) => r.includes("slow finished"))),
		])
	}
	return {
		transcript,
		wire: block(cell.kind === "call" ? callWireChecks(id, wireRecords) : timeoutWireChecks(cell, wireRecords)),
	}
}

async function editsCell(cell, ctx) {
	const { cellDir, workspace, home, wire, writeConfig, stdioEntry } = ctx
	const stateFile = path.join(cellDir, "server-state.jsonl")
	const run = startCli({ cellDir, workspace, home, watch: true, args: ["--stdin-prompt-stream"] })
	run.child.stdin.on("error", () => {})
	const checks = []
	const step = (name, pass, detail) => {
		checks.push(check(name, pass, detail))
		console.log(`  ${pass ? "ok  " : "FAIL"} ${name}`)
	}
	// The server entry in the newest MCP view state; null once it is gone.
	const current = () => {
		const state = readJsonl(stateFile).at(-1)
		return state && (state.servers.find((s) => s.name === SERVER_NAME) ?? null)
	}
	// The session process: the newest one started with `tag` that was asked for its tools.
	const sessionPid = (tag) => {
		const records = readJsonl(wire)
		const tagged = new Set(records.filter((r) => r.kind === "start" && r.argv.includes(tag)).map((r) => r.pid))
		return messages(records, "tools/list")
			.filter((r) => tagged.has(r.pid))
			.at(-1)?.pid
	}
	const fixturePids = () => readJsonl(wire).flatMap((r) => (r.kind === "start" ? [r.pid] : []))
	const connected = async (tag) => {
		const pid = await until(() => current()?.status === "connected" && sessionPid(tag))
		return pid && alive(pid) ? pid : undefined
	}
	const exits = (pid) => until(() => pid && !alive(pid))

	try {
		await run.started()
		run.send({ command: "ping", requestId: "ping" })

		const first = await connected("v1")
		step("initial connection", first, { pid: first })

		if (first) {
			writeConfig({ ...stdioEntry("v1"), disabled: true })
			const disabled = await until(() => current()?.disabled === true && current().status === "disconnected")
			step("disabled: true -> server shown disabled and disconnected", disabled, current()?.status)
			step("disabled: true -> process exits", await exits(first), { pid: first })

			writeConfig(stdioEntry("v2"))
			const second = await connected("v2")
			step("re-enabled with new args -> reconnects with a new pid", second && second !== first, { pid: second })

			writeConfig(stdioEntry("v3"))
			const third = await connected("v3")
			step("args changed while connected -> new pid", third && third !== second, { pid: third })
			step("args changed while connected -> old process exits", await exits(second), { pid: second })

			const nonce = `nonce-${randomUUID()}`
			run.send({
				command: "start",
				requestId: "echo",
				prompt: `Call the echo tool of the MCP server named "${SERVER_NAME}" with the text "${nonce}", then finish with attempt_completion quoting the result. Do not use any other tool.`,
			})
			const answered = await until(
				() => mcpResults(run.events()).some((r) => r.includes(`echo[v3]: ${nonce}`)),
				90_000,
			)
			step("agent calls echo on the reconnected server", answered, { nonce })
			await until(
				() => run.events().some((e) => e.type === "control" && e.requestId === "echo" && e.subtype === "done"),
				60_000,
			)

			writeConfig(undefined)
			step("entry removed -> server gone from the list", await until(() => current() === null), current()?.status)
			step("entry removed -> process exits", await exits(third), { pid: third })
		}
		run.send({ command: "shutdown", requestId: "shutdown" })
		run.child.stdin.end()
		await until(() => run.exit, 60_000)
	} finally {
		if (!run.exit) run.kill("SIGKILL")
		await run.done
	}
	step("CLI exited 0", run.exit.code === 0, run.exit)
	step("no fixture process left", await until(() => !fixturePids().some(alive)))

	const records = readJsonl(wire)
	const protocol =
		cell.server === "modern"
			? [
					check("no initialize", messages(records, "initialize").length === 0),
					modernMetaChecks(requests(records).filter((r) => r.method !== "server/discover")),
				]
			: [check("legacy handshake used", messages(records, "initialize").length > 0)]
	return { transcript: block(checks), wire: block(protocol) }
}

async function runCell(id) {
	const cell = MATRIX[id]
	const cellDir = path.join(OUT, id)
	fs.mkdirSync(cellDir, { recursive: true })
	for (const file of [
		"verdict.json",
		"transcript.jsonl",
		"wire.jsonl",
		"server-state.jsonl",
		"cli-stderr.log",
		"mcp.json",
	]) {
		fs.rmSync(path.join(cellDir, file), { force: true })
	}
	const wire = path.join(cellDir, "wire.jsonl")
	// realpath: macOS's temp dir is a symlink, and the CLI's cwd is the resolved one.
	const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "roo-direct-use-")))
	const workspace = path.join(scratch, "workspace")
	const home = path.join(scratch, "home")
	fs.mkdirSync(path.join(workspace, ".roo"), { recursive: true })
	fs.mkdirSync(home)

	const extra = cell.kind === "timeout" ? { timeout: TIMEOUT_SECONDS } : {}
	const common = { alwaysAllow: ["echo", "slow"], ...extra }
	const writeConfig = (entry) => {
		const text = JSON.stringify({ mcpServers: entry ? { [SERVER_NAME]: entry } : {} }, null, 2)
		fs.writeFileSync(path.join(workspace, ".roo/mcp.json"), text)
		fs.appendFileSync(path.join(cellDir, "mcp.json"), text + "\n")
	}
	const stdioEntry = (tag) => ({
		command: process.execPath,
		args: [path.join(HERE, `${cell.server}-server.mjs`), "--log", wire, ...(tag ? ["--tag", tag] : [])],
		...common,
	})

	let server
	try {
		if (cell.transport === "stdio") {
			writeConfig(stdioEntry(cell.kind === "edits" ? "v1" : undefined))
		} else {
			server = await startFixtureServer(cell, wire)
			const type = cell.transport === "sse" ? "sse" : "streamable-http"
			writeConfig({ type, url: server.url, ...common })
		}
		const ctx = { id, cellDir, workspace, home, wire, writeConfig, stdioEntry }
		const result = await (cell.kind === "edits" ? editsCell(cell, ctx) : callCell(cell, ctx))
		const serverState = serverStateChecks(readJsonl(path.join(cellDir, "server-state.jsonl")))
		const pass = result.transcript.pass && serverState.pass && (flags.phase === "baseline" || result.wire.pass)
		return {
			cell: id,
			phase: flags.phase,
			pass,
			model: flags.model,
			transcript: result.transcript,
			serverState,
			wire: result.wire,
		}
	} finally {
		server?.stop()
		fs.rmSync(scratch, { recursive: true, force: true })
	}
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

fs.mkdirSync(OUT, { recursive: true })

if (!flags["skip-build"]) {
	const turbo = ["pnpm", "exec", "turbo", "bundle", "build", "--concurrency=2", "--log-order", "grouped"]
	const filters = ["--output-logs", "new-only", "--filter=roo-cline", "--filter=@roo-code/cli"]
	execFileSync(HEAVY, [...turbo, ...filters], { cwd: ROOT, env: childEnv(), stdio: "inherit" })
}
for (const file of [BUNDLE, CLI]) if (!fs.existsSync(file)) usage(`${file} is missing: run without --skip-build`)
if (!fs.existsSync(ENV_FILE)) usage(`${ENV_FILE} is missing`)

const summaryFile = path.join(OUT, "summary.json")
const summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, "utf8")) : {}
const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).trim()
const bundleSha256 = createHash("sha256").update(fs.readFileSync(BUNDLE)).digest("hex")
let failed = 0

for (const id of cells) {
	console.log(`== ${id} (${flags.phase})`)
	let verdict
	try {
		verdict = await runCell(id)
	} catch (error) {
		verdict = { cell: id, phase: flags.phase, pass: false, error: redact(String(error?.stack ?? error)) }
	}
	Object.assign(verdict, { commit, bundleSha256, finishedAt: new Date().toISOString() })
	fs.writeFileSync(path.join(OUT, id, "verdict.json"), redact(JSON.stringify(verdict, null, 2)) + "\n")
	const blocks = ["transcript", "serverState", "wire"].map(
		(b) => `${b}=${verdict[b] ? (verdict[b].pass ? "pass" : "FAIL") : "-"}`,
	)
	console.log(`== ${id}: ${verdict.pass ? "PASS" : "FAIL"} (${blocks.join(" ")})`)
	summary[id] = { pass: verdict.pass, phase: flags.phase, commit, bundleSha256, blocks: blocks.join(" ") }
	fs.writeFileSync(summaryFile, JSON.stringify(summary, null, 2) + "\n")
	if (!verdict.pass) failed++
}

console.log(`${cells.length - failed}/${cells.length} cells passed; evidence in ${OUT}`)
process.exit(failed ? 1 : 0)
