// Direct use of the MCP client: the real extension bundle, hosted by the Roo CLI,
// talking to the fixture servers with a real model. See README.md.
//
//   node run-direct-use.mjs <evidence-dir> [--phase baseline|after]
//       [--cells a,b] [--skip-build] [--no-watcher-shim]
//
// Do not wrap this in heavy.sh: it queues the build and the matrix through
// heavy.sh itself, one after the other.

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
	createWriteStream,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE_TEXT, RESOURCE_URI } from "./common.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "../../../..")
const HEAVY = process.env.ROO_HEAVY ?? resolve(ROOT, "../_shared/heavy.sh")
const RIPGREPRC = "/Users/b.c.nims/.claude/ripgreprc"
const ENV_FILE = join(ROOT, "apps/vscode-e2e/.env.local")
const CLI = join(ROOT, "apps/cli/dist/index.js")
const EXTENSION = join(ROOT, "src/dist")
const MODEL = process.env.ROO_MATRIX_MODEL ?? "openai/gpt-4.1"
const PROTOCOL = "2026-07-28"
const CELL_TIMEOUT_MS = 6 * 60_000

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		phase: { type: "string", default: "after" },
		cells: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		"matrix-only": { type: "boolean", default: false },
		"no-watcher-shim": { type: "boolean", default: false },
	},
})

if (!positionals[0] || !["baseline", "after"].includes(flags.phase)) {
	console.error("usage: node run-direct-use.mjs <evidence-dir> [--phase baseline|after] [--cells a,b] [--skip-build]")
	process.exit(64)
}

const EVIDENCE = resolve(positionals[0])
mkdirSync(EVIDENCE, { recursive: true })

const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const redact = (text) => text.replace(/sk-(or-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED]")
const save = (file, text) => writeFileSync(file, redact(text))
const readJsonl = (file) =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.flatMap((line) => {
					try {
						return [JSON.parse(line)]
					} catch {
						return []
					}
				})
		: []

async function waitUntil(predicate, timeoutMs, what) {
	const deadline = Date.now() + timeoutMs

	while (Date.now() < deadline) {
		const result = predicate()

		if (result) {
			return result
		}

		await sleep(200)
	}

	throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
}

const isAlive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

function heavy(args, logFile) {
	const result = spawnSync(HEAVY, args, {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	})
	const output = `$ heavy.sh ${args.join(" ")}\n${result.stdout ?? ""}${result.stderr ?? ""}\nexit ${result.status}\n`
	writeFileSync(logFile, redact(output), { flag: "a" })

	if (result.status !== 0) {
		console.error(output.slice(-6000))
		throw new Error(`heavy.sh ${args.join(" ")} exited ${result.status}`)
	}
}

function build() {
	const log = join(EVIDENCE, "build.log")
	writeFileSync(log, "")
	const turbo = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]
	heavy(["pnpm", "exec", "turbo", "bundle", "--filter=roo-cline", ...turbo], log)
	heavy(["pnpm", "exec", "turbo", "build", "--filter=@roo-code/cli...", ...turbo], log)
}

// ---------------------------------------------------------------------------
// One CLI session
// ---------------------------------------------------------------------------

/** Workspace, logs and fixture HTTP servers belonging to one cell. */
function createCell(name) {
	const dir = join(EVIDENCE, name)
	rmSync(dir, { recursive: true, force: true })
	mkdirSync(dir, { recursive: true })

	const workspace = mkdtempSync(join(tmpdir(), "roo-mcp-ws-"))
	const home = mkdtempSync(join(tmpdir(), "roo-mcp-home-"))
	mkdirSync(join(workspace, ".roo"))

	const cell = {
		name,
		dir,
		workspace,
		home,
		wireLog: join(dir, "wire.jsonl"),
		stateLog: join(dir, "server-state.jsonl"),
		servers: [],
		wire: () => readJsonl(cell.wireLog),
		states: () => readJsonl(cell.stateLog),
		writeConfig(mcpServers, label = "") {
			const text = JSON.stringify({ mcpServers }, null, 2)
			writeFileSync(join(workspace, ".roo", "mcp.json"), text)
			save(join(dir, `mcp${label}.json`), text)
		},
		cleanup() {
			for (const server of cell.servers) {
				server.kill("SIGTERM")
			}

			rmSync(workspace, { recursive: true, force: true })
			rmSync(home, { recursive: true, force: true })
		},
	}

	return cell
}

const serverArgs = (cell, flavour, transport, extra = []) => [
	join(HERE, `${flavour}-server.mjs`),
	"--transport",
	transport,
	"--log",
	cell.wireLog,
	...extra,
]

const COMMON_CONFIG = { alwaysAllow: ["echo", "slow"] }

const stdioConfig = (cell, flavour, extra = {}, args = []) => ({
	type: "stdio",
	command: process.execPath,
	args: serverArgs(cell, flavour, "stdio", args),
	...COMMON_CONFIG,
	...extra,
})

async function httpConfig(cell, flavour, transport, extra = {}) {
	const child = spawn(process.execPath, serverArgs(cell, flavour, transport), { stdio: ["ignore", "pipe", "pipe"] })
	cell.servers.push(child)
	child.stderr.pipe(createWriteStream(join(cell.dir, "server.stderr.log")))
	const [line] = await new Promise((done, fail) => {
		createInterface({ input: child.stdout }).once("line", (first) => done([first]))
		child.once("exit", (code) => fail(new Error(`fixture server exited ${code} before listening`)))
	})

	return {
		type: transport === "sse" ? "sse" : "streamable-http",
		url: JSON.parse(line).url,
		...COMMON_CONFIG,
		...extra,
	}
}

/** Starts the CLI, recording every stdout line with its arrival time. */
function startCli(cell, { extraArgs = [], watcherShim = false } = {}) {
	const require = createRequire(join(ROOT, "package.json"))
	const dotenvx = join(dirname(require.resolve("@dotenvx/dotenvx/package.json")), "src/cli/dotenvx.js")

	const args = [
		dotenvx,
		"run",
		"-f",
		ENV_FILE,
		"--",
		process.execPath,
		"--import",
		pathToFileURL(join(HERE, "host-preload.mjs")).href,
		CLI,
		"--print",
		"--oneshot",
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--exit-on-error",
		"--workspace",
		cell.workspace,
		"--extension",
		EXTENSION,
		"--provider",
		"openrouter",
		"--model",
		MODEL,
		"--mode",
		"code",
		"--reasoning-effort",
		"disabled",
		...extraArgs,
	]

	const env = {
		...process.env,
		// Keeps the user's ~/.roo (CLI settings, rules, modes) out of the run.
		HOME: cell.home,
		RIPGREP_CONFIG_PATH: RIPGREPRC,
		USE_BUILTIN_RIPGREP: "0",
		ROO_MCP_STATE_LOG: cell.stateLog,
		ROO_MCP_WATCHER_SHIM: watcherShim ? "1" : "0",
	}
	delete env.NODE_ENV

	const child = spawn(process.execPath, args, {
		cwd: cell.workspace,
		env,
		detached: true,
		stdio: ["pipe", "pipe", "pipe"],
	})
	const events = []
	const lines = []
	let stderr = ""
	let exit

	createInterface({ input: child.stdout }).on("line", (line) => {
		const t = Date.now()
		lines.push({ t, line })

		try {
			events.push({ t, ...JSON.parse(line) })
		} catch {
			// dotenvx banner and other non-JSON output is kept in `lines` only.
		}
	})
	child.stderr.on("data", (chunk) => (stderr += chunk))
	const closed = new Promise((done) => child.on("close", (code, signal) => done((exit = { code, signal }))))

	const killTree = () => {
		try {
			// Only the process group this runner started.
			process.kill(-child.pid, "SIGKILL")
		} catch {
			// Already gone.
		}
	}

	const timer = setTimeout(() => {
		stderr += `\n[runner] killed after ${CELL_TIMEOUT_MS}ms\n`
		killTree()
	}, CELL_TIMEOUT_MS)

	return {
		child,
		events,
		exited: () => exit,
		send: (command) => child.stdin.write(JSON.stringify(command) + "\n"),
		async finish() {
			await Promise.race([closed, sleep(60_000)])

			if (!exit) {
				stderr += "\n[runner] did not exit; killed\n"
				killTree()
				await closed
			}

			clearTimeout(timer)
			save(join(cell.dir, "transcript.jsonl"), lines.map((entry) => entry.line).join("\n") + "\n")
			save(
				join(cell.dir, "transcript.timed.jsonl"),
				lines.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
			)
			save(join(cell.dir, "cli.stderr.log"), stderr)
			return exit
		},
	}
}

const toolResults = (events) =>
	events
		.filter((e) => e.type === "tool_result" && e.subtype === "mcp")
		.map((e) => String(e.tool_result?.output ?? ""))

const useMcpPrompt = (server, nonce) =>
	`This is an automated MCP client test. Use only the MCP server named "${server}". ` +
	`Step 1: call its echo tool with message "${nonce}". ` +
	`Step 2: read its resource ${RESOURCE_URI} with access_mcp_resource. ` +
	`Step 3: call attempt_completion and quote both results verbatim. ` +
	`Do not run commands and do not read or write files. If a step fails or the server or tool is not available, ` +
	`do not retry and do not work around it; report that with attempt_completion.`

// ---------------------------------------------------------------------------
// Wire log analysis
// ---------------------------------------------------------------------------

const inbound = (records) => records.filter((r) => r.kind === "in" && typeof r.message?.method === "string")
const methodsOf = (records) => inbound(records).map((r) => r.message.method)
const check = (checks, name, pass, detail) => checks.push({ name, pass: Boolean(pass), ...(detail && { detail }) })

function hasEnvelope(record) {
	const meta = record.message.params?._meta
	return (
		meta?.["io.modelcontextprotocol/protocolVersion"] === PROTOCOL &&
		meta["io.modelcontextprotocol/clientCapabilities"] !== undefined &&
		meta["io.modelcontextprotocol/clientInfo"]?.name === "Roo Code"
	)
}

function modernStdioWire(records) {
	const checks = []
	const requests = inbound(records).filter((r) => r.message.id !== undefined)
	const session = requests.find((r) => r.message.method === "tools/call")?.pid
	const probe = requests.find((r) => r.message.method === "server/discover" && r.pid !== session)?.pid
	const sessionRequests = requests.filter((r) => r.pid === session)

	check(checks, "a sibling process receives server/discover", probe !== undefined && session !== undefined)
	check(
		checks,
		`every session request carries the ${PROTOCOL} _meta envelope with clientInfo "Roo Code"`,
		sessionRequests.length > 0 && sessionRequests.every(hasEnvelope),
		`${sessionRequests.filter(hasEnvelope).length}/${sessionRequests.length}`,
	)
	check(checks, "no initialize", !methodsOf(records).includes("initialize"))
	return checks
}

function modernHttpWire(records) {
	const checks = []
	const http = records.filter((r) => r.kind === "http")
	const requests = http.filter((r) => r.body?.method && r.body.id !== undefined)
	const verbs = [...new Set(http.map((r) => r.method))]

	check(checks, "POST only (no GET or DELETE)", http.length > 0 && verbs.join() === "POST", verbs.join())
	check(
		checks,
		`every request has MCP-Protocol-Version ${PROTOCOL} and a matching Mcp-Method`,
		requests.length > 0 &&
			requests.every(
				(r) => r.headers["mcp-protocol-version"] === PROTOCOL && r.headers["mcp-method"] === r.body.method,
			),
	)
	const named = requests.filter((r) => ["tools/call", "resources/read"].includes(r.body.method))
	check(
		checks,
		"tools/call and resources/read carry Mcp-Name",
		named.length && named.every((r) => r.headers["mcp-name"]),
	)
	check(checks, "no Mcp-Session-Id", !http.some((r) => r.headers["mcp-session-id"]))
	check(checks, "no initialize", !methodsOf(records).includes("initialize"))
	return checks
}

function legacyWire(records, transport) {
	const checks = []
	const methods = methodsOf(records)
	const initialize = methods.indexOf("initialize")

	check(checks, "initialize", initialize !== -1)
	check(checks, "notifications/initialized", methods.includes("notifications/initialized"))

	if (transport === "sse" || flags.phase === "baseline") {
		check(checks, "no server/discover probe", !methods.includes("server/discover"))
		return checks
	}

	const probe = methods.indexOf("server/discover")
	check(checks, "server/discover probe before initialize", probe !== -1 && probe < initialize)

	if (transport === "http") {
		const rejected = records.find((r) => r.kind === "http-close" && r.rpcMethod === "server/discover")
		check(checks, "probe rejected", rejected?.status >= 400, `status ${rejected?.status}`)
	}

	return checks
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function useCell(flavour, transport) {
	return async (cell) => {
		const config = transport === "stdio" ? stdioConfig(cell, flavour) : await httpConfig(cell, flavour, transport)
		cell.writeConfig({ fixture: config })

		const nonce = `nonce-${randomBytes(6).toString("hex")}`
		const cli = startCli(cell, { extraArgs: [useMcpPrompt("fixture", nonce)] })
		const exit = await cli.finish()
		const results = toolResults(cli.events)
		const transcript = []

		check(
			transcript,
			"nonce echoed in a tool result",
			results.some((r) => r.includes(`echo: ${nonce}`)),
		)
		check(
			transcript,
			"resource text in a tool result",
			results.some((r) => r.includes(RESOURCE_TEXT)),
		)
		check(transcript, "CLI exited 0", exit.code === 0, JSON.stringify(exit))

		const records = cell.wire()
		const wire =
			flavour === "legacy"
				? legacyWire(records, transport)
				: transport === "stdio"
					? modernStdioWire(records)
					: modernHttpWire(records)

		return { transcript, wire, nonce, toolResults: results }
	}
}

function timeoutCell(transport) {
	return async (cell) => {
		const extra = { timeout: 2 }
		const config =
			transport === "stdio" ? stdioConfig(cell, "modern", extra) : await httpConfig(cell, "modern", "http", extra)
		cell.writeConfig({ fixture: config })

		const prompt =
			`This is an automated MCP client test. Call the tool function mcp--fixture--slow (the "slow" tool of the ` +
			`MCP server "fixture"; it is a tool, not a resource) with the argument seconds set to 10, exactly once. ` +
			`It may fail. Do not retry. Then call attempt_completion reporting what happened.`
		const cli = startCli(cell, { extraArgs: [prompt] })
		const exit = await cli.finish()

		const use = cli.events.find(
			(e) =>
				e.type === "tool_use" &&
				e.subtype === "mcp" &&
				e.done &&
				String(e.tool_use?.input?.raw).includes('"toolName":"slow"'),
		)
		const error = use && cli.events.find((e) => e.t >= use.t && e.type === "error")
		const transcriptMs = error ? error.t - use.t : undefined
		const transcript = []

		check(
			transcript,
			"tool error about 2s after the call",
			transcriptMs !== undefined && transcriptMs >= 1_500 && transcriptMs <= 6_000,
			error ? `${transcriptMs}ms: ${String(error.content).slice(0, 200)}` : "no error event after the call",
		)
		check(transcript, "no successful slow result", !toolResults(cli.events).some((r) => r.includes("slept")))
		check(transcript, "CLI exited 0", exit.code === 0, JSON.stringify(exit))

		const records = cell.wire()
		const call = inbound(records).find((r) => r.message.method === "tools/call")
		const cancelled = inbound(records).filter((r) => r.message.method === "notifications/cancelled")
		const wire = []
		check(wire, "slow tools/call received", call)

		if (transport === "stdio") {
			const after = call && cancelled.find((r) => r.pid === call.pid)
			const ms = after && after.ts - call.ts
			check(wire, "notifications/cancelled about 2s after the call", ms >= 1_500 && ms <= 4_000, `${ms}ms`)
		} else {
			const close = records.find((r) => r.kind === "http-close" && r.rpcMethod === "tools/call")
			check(
				wire,
				"client closed the request stream about 2s after the call",
				close && !close.completed && close.elapsedMs >= 1_500 && close.elapsedMs <= 4_000,
				close ? `completed=${close.completed} after ${close.elapsedMs}ms` : "no close recorded",
			)
			check(wire, "no notifications/cancelled POST", cancelled.length === 0)
		}

		return { transcript, wire }
	}
}

/**
 * One CLI session held open over stdin; `.roo/mcp.json` is edited underneath it:
 * change args, set disabled, clear disabled, remove the entry.
 */
function configEditCell(flavour) {
	return async (cell) => {
		const shim = !flags["no-watcher-shim"]
		const config = (extra, tag) => ({ fixture: stdioConfig(cell, flavour, extra, ["--tag", tag]) })
		cell.writeConfig(config({}, "v1"), ".0-initial")

		const cli = startCli(cell, { extraArgs: ["--stdin-prompt-stream"], watcherShim: shim })
		const transcript = []
		const wire = []
		let turns = 0

		// The first turn starts the task. A completed task stays open in the CLI (it
		// refuses a second `start`), so later turns are messages continuing it.
		const ask = async (label) => {
			const nonce = `nonce-${randomBytes(6).toString("hex")}`
			const requestId = `turn-${++turns}`
			const command = turns === 1 ? "start" : "message"
			const from = cli.events.length
			const reply = () => cli.events.slice(from).filter((e) => e.requestId === requestId)
			const rejected = () => reply().find((e) => e.type === "control" && e.subtype === "error")
			// Without its server the model may ask a follow-up question instead of
			// completing; that also ends the turn, and the next message answers it.
			const ended = () => reply().some((e) => e.type === "result" || (e.subtype === "followup" && e.done))
			const preamble =
				command === "start"
					? ""
					: "The MCP configuration may have changed. Make these calls again now with the new values, " +
						"even though you made similar calls before, and do not ask follow-up questions. "
			cli.send({ command, requestId, prompt: preamble + useMcpPrompt("fixture", nonce) })
			await waitUntil(() => cli.exited() || rejected() || ended(), 150_000, `${label}: the turn to end`)

			// A turn that never ran must not count as "the tool was unavailable".
			if (!ended()) {
				throw new Error(`${label}: the turn did not run (${rejected()?.content ?? "CLI exited"})`)
			}

			return toolResults(cli.events.slice(from)).some((r) => r.includes(`echo: ${nonce}`))
		}

		const starts = (tag) => cell.wire().filter((r) => r.kind === "process-start" && r.tag === tag)
		const live = () =>
			cell
				.wire()
				.filter((r) => r.kind === "process-start" && isAlive(r.pid))
				.map((r) => r.pid)
		const fixtureState = () =>
			cell
				.states()
				.at(-1)
				?.servers.find((server) => server.name === "fixture")
		const connected = () => fixtureState()?.status === "connected" && fixtureState().tools?.includes("echo")

		/** Writes a new config, then waits for the hub and the processes to follow. */
		const edit = async (label, mcpServers, expectation, predicate) => {
			const before = live()
			cell.writeConfig(mcpServers, `.${turns}-${label}`)
			let failure

			try {
				await waitUntil(predicate, 20_000, expectation)
			} catch (error) {
				failure = error.message
			}

			check(transcript, `${label}: ${expectation}`, !failure, failure ?? JSON.stringify(fixtureState() ?? null))
			return before
		}

		const exited = async (label, pids) => {
			try {
				await waitUntil(() => pids.every((pid) => !isAlive(pid)), 10_000, "the old server process to exit")
				check(wire, `${label}: old process exited`, pids.length > 0, `pids ${pids.join()}`)
			} catch (error) {
				check(wire, `${label}: old process exited`, false, `${error.message}; pids ${pids.join()}`)
			}
		}

		try {
			await waitUntil(() => cli.events.some((e) => e.type === "system"), 60_000, "the CLI to start")
			check(transcript, "initial: echo works", await ask("initial"))

			let before = await edit(
				"args",
				config({}, "v2"),
				"server reconnects",
				() => starts("v2").length && connected(),
			)
			await exited("args", before)
			check(wire, "args: a new process appears", starts("v2").length > 0)
			check(transcript, "args: echo works", await ask("args"))

			before = await edit("disabled", config({ disabled: true }, "v2"), "server is disabled", () => {
				return fixtureState()?.disabled === true && fixtureState().status === "disconnected"
			})
			await exited("disabled", before)
			check(transcript, "disabled: echo is unavailable", !(await ask("disabled")))

			const startsBefore = starts("v3").length
			await edit("enabled", config({}, "v3"), "server reconnects", () => starts("v3").length && connected())
			check(wire, "enabled: a new process appears", starts("v3").length > startsBefore)
			check(transcript, "enabled: echo works", await ask("enabled"))

			before = await edit("removed", {}, "server disappears", () => cell.states().length && !fixtureState())
			await exited("removed", before)
			check(transcript, "removed: echo is unavailable", !(await ask("removed")))

			cli.send({ command: "shutdown", requestId: "shutdown" })
		} catch (error) {
			check(transcript, "session ran to the end", false, error.message)
		}

		cli.child.stdin.end()
		const exit = await cli.finish()
		check(transcript, "CLI exited 0", exit.code === 0, JSON.stringify(exit))

		return { transcript, wire, watcherShim: shim }
	}
}

const CELLS = {
	"modern-stdio": useCell("modern", "stdio"),
	"modern-http": useCell("modern", "http"),
	"legacy-stdio": useCell("legacy", "stdio"),
	"legacy-http": useCell("legacy", "http"),
	"legacy-sse": useCell("legacy", "sse"),
	"timeout-modern-http": timeoutCell("http"),
	"timeout-modern-stdio": timeoutCell("stdio"),
	"config-edits-legacy-stdio": configEditCell("legacy"),
	"config-edits-modern-stdio": configEditCell("modern"),
}

const selected = flags.cells ? flags.cells.split(",") : Object.keys(CELLS)
const unknown = selected.filter((name) => !CELLS[name])

if (unknown.length) {
	console.error(`unknown cells: ${unknown.join(", ")}; known: ${Object.keys(CELLS).join(", ")}`)
	process.exit(64)
}

async function runMatrix() {
	for (const file of [CLI, join(EXTENSION, "extension.js"), ENV_FILE]) {
		if (!existsSync(file)) {
			throw new Error(`missing ${file}`)
		}
	}

	const bundle = join(EXTENSION, "extension.js")
	const summary = {
		phase: flags.phase,
		model: MODEL,
		head: spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim(),
		bundle: {
			path: bundle,
			sha256: createHash("sha256").update(readFileSync(bundle)).digest("hex"),
			modified: statSync(bundle).mtime.toISOString(),
		},
		cells: {},
	}

	for (const name of selected) {
		const cell = createCell(name)
		let result

		try {
			result = await CELLS[name](cell)
		} catch (error) {
			result = { transcript: [], wire: [], error: String(error?.stack ?? error) }
		}

		cell.cleanup()

		// Evidence files the fixtures wrote themselves may hold anything they received.
		for (const file of [cell.wireLog, cell.stateLog]) {
			if (existsSync(file)) {
				save(file, readFileSync(file, "utf8"))
			}
		}

		const checks = [...result.transcript, ...result.wire]
		const pass = !result.error && checks.length > 0 && checks.every((c) => c.pass)
		summary.cells[name] = { pass, ...result }
		save(join(cell.dir, "result.json"), JSON.stringify(summary.cells[name], null, 2))
		save(join(EVIDENCE, "summary.json"), JSON.stringify(summary, null, 2))

		console.log(`${pass ? "PASS" : "FAIL"} ${name}`)

		for (const failed of checks.filter((c) => !c.pass)) {
			console.log(`     - ${failed.name}${failed.detail ? ` (${failed.detail})` : ""}`)
		}

		if (result.error) {
			console.log(`     - ${result.error}`)
		}
	}

	const failures = Object.values(summary.cells).filter((c) => !c.pass).length
	console.log(`${selected.length - failures}/${selected.length} cells passed; ${join(EVIDENCE, "summary.json")}`)
	return failures === 0 ? 0 : 1
}

if (flags["matrix-only"]) {
	process.exit(await runMatrix())
} else {
	if (!flags["skip-build"]) {
		build()
	}

	const matrix = spawnSync(
		HEAVY,
		[process.execPath, fileURLToPath(import.meta.url), ...process.argv.slice(2), "--matrix-only"],
		{ cwd: ROOT, stdio: "inherit" },
	)
	process.exit(matrix.status ?? 1)
}
