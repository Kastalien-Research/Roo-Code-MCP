// Direct-use verification: the real extension bundle, hosted by the CLI, against the
// fixture servers, with a real model.
//
//   npx dotenvx run -f apps/vscode-e2e/.env.local -- \
//     node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs <run-dir> \
//     [--phase baseline|after] [--cells a,b] [--baseline <dir>] [--skip-build]
//
// Do not wrap this in heavy.sh: it queues its own build and matrix run through it
// (override the helper with HEAVY=<path>; without one the steps run directly).
//
// Each cell gets a fresh workspace holding only .roo/mcp.json and writes
// <run-dir>/<cell>/{mcp.json,wire.jsonl,transcript.jsonl,stderr.log,result.json}.
// The phase defaults to "baseline" when <run-dir> is named so, else "after".
// Exit 0 means every cell did what the phase expects.

import { spawn, spawnSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE_TEXT, RESOURCE_URI, SLOW_DONE_TEXT } from "./common.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../../..")
const CLI_DIR = path.join(ROOT, "apps/cli")
const EXTENSION_DIR = path.join(ROOT, "src/dist")
const HEAVY = process.env.HEAVY ?? path.resolve(ROOT, "../_shared/heavy.sh")
const MODEL = process.env.ROO_DIRECT_USE_MODEL ?? "openai/gpt-4.1"
const CELL_TIMEOUT_MS = 240_000
const SERVER = "fixture"
const PROTOCOL = "2026-07-28"
const META = "io.modelcontextprotocol/"

// What each cell is expected to do on each phase. "fail-connect": the unmodified
// client cannot connect to a 2026-07-28-only server.
const CELLS = [
	{ name: "modern-stdio", era: "modern", transport: "stdio", kind: "connect", baseline: "fail-connect" },
	{ name: "modern-http", era: "modern", transport: "http", kind: "connect", baseline: "fail-connect" },
	{ name: "legacy-stdio", era: "legacy", transport: "stdio", kind: "connect", baseline: "pass" },
	{ name: "legacy-http", era: "legacy", transport: "http", kind: "connect", baseline: "pass" },
	{ name: "legacy-sse", era: "legacy", transport: "sse", kind: "connect", baseline: "pass" },
	{ name: "timeout-modern-http", era: "modern", transport: "http", kind: "timeout", baseline: "fail-connect" },
	{ name: "timeout-modern-stdio", era: "modern", transport: "stdio", kind: "timeout", baseline: "fail-connect" },
	{ name: "config-edits", era: "legacy", transport: "stdio", kind: "config-edits", baseline: "pass" },
]

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		phase: { type: "string" },
		cells: { type: "string" },
		baseline: { type: "string" },
		"skip-build": { type: "boolean", default: false },
	},
})

if (!positionals[0]) {
	console.error("usage: run-direct-use.mjs <run-dir> [--phase baseline|after] [--cells a,b] [--baseline <dir>]")
	process.exit(64)
}

const runDir = path.resolve(positionals[0])
const phase = flags.phase ?? (path.basename(runDir) === "baseline" ? "baseline" : "after")
const baselineDir = path.resolve(flags.baseline ?? path.join(runDir, "../baseline"))
const selected = flags.cells ? flags.cells.split(",") : CELLS.map((cell) => cell.name)
const unknown = selected.filter((name) => !CELLS.some((cell) => cell.name === name))

if (unknown.length || !["baseline", "after"].includes(phase)) {
	console.error(unknown.length ? `unknown cells: ${unknown}` : `unknown phase: ${phase}`)
	process.exit(64)
}

const env = { ...process.env }
const ripgreprc = path.join(os.homedir(), ".claude/ripgreprc")

if (!env.RIPGREP_CONFIG_PATH && existsSync(ripgreprc)) {
	env.RIPGREP_CONFIG_PATH = ripgreprc
}

/** Run a command through the host-safety queue when there is one. */
function heavy(command, args, options = {}) {
	const [file, argv] = existsSync(HEAVY) ? [HEAVY, [command, ...args]] : [command, args]
	const { status, signal } = spawnSync(file, argv, { cwd: ROOT, env, stdio: "inherit", ...options })
	return status ?? (signal ? 1 : 0)
}

// Outer process: build, then re-run this script as one queued heavy step. The two
// queue separately so that a build never holds a slot while waiting for another.
if (!env.MCP_DIRECT_USE_INNER) {
	if (!env.OPENROUTER_API_KEY) {
		console.error("OPENROUTER_API_KEY is not set; run through `npx dotenvx run -f apps/vscode-e2e/.env.local --`")
		process.exit(64)
	}

	if (!flags["skip-build"]) {
		const status = heavy("pnpm", [
			"exec",
			"turbo",
			"bundle",
			"build",
			"--filter=roo-cline",
			"--filter=@roo-code/cli",
			"--concurrency=2",
			"--log-order",
			"grouped",
			"--output-logs",
			"new-only",
		])

		if (status !== 0) {
			console.error(`build failed with exit code ${status}`)
			process.exit(status)
		}
	}

	process.exit(
		heavy("node", [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
			env: { ...env, MCP_DIRECT_USE_INNER: "1" },
		}),
	)
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const serverScript = (cell) => path.join(HERE, `${cell.era}-server.mjs`)

async function startHttpServer(cell, wireLog) {
	const child = spawn(process.execPath, [serverScript(cell), cell.transport, "--log", wireLog], {
		stdio: ["ignore", "pipe", "inherit"],
	})

	const port = await new Promise((resolve, reject) => {
		let output = ""
		const timer = setTimeout(() => reject(new Error("fixture server did not report a port")), 10_000)
		child.once("exit", (code) => reject(new Error(`fixture server exited with code ${code}`)))
		child.stdout.on("data", (data) => {
			output += data
			const match = output.match(/LISTENING (\d+)/)

			if (match) {
				clearTimeout(timer)
				resolve(match[1])
			}
		})
	})

	return { child, url: `http://127.0.0.1:${port}/${cell.transport === "sse" ? "sse" : "mcp"}` }
}

const stdioEntry = (cell, wireLog, extraArgs = []) => ({
	type: "stdio",
	command: process.execPath,
	args: [serverScript(cell), "stdio", "--log", wireLog, ...extraArgs],
})

function serverEntry(cell, wireLog, url) {
	const base = url ? { type: cell.transport === "sse" ? "sse" : "streamable-http", url } : stdioEntry(cell, wireLog)

	return { ...base, alwaysAllow: ["echo", "slow"], ...(cell.kind === "timeout" ? { timeout: 2 } : {}) }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const redact = (text) => text.replaceAll(env.OPENROUTER_API_KEY, "[REDACTED]")

function startCli({ workspace, extraArgs, nodeArgs = [] }) {
	const cliEnv = { ...env }
	delete cliEnv.ROO_EXTENSION_PATH
	delete cliEnv.ROO_CLI_ROOT
	delete cliEnv.MCP_DIRECT_USE_INNER

	const args = [
		...nodeArgs,
		path.join(CLI_DIR, "dist/index.js"),
		"--print",
		"--oneshot",
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--exit-on-error",
		"--provider",
		"openrouter",
		"--model",
		MODEL,
		"--reasoning-effort",
		"disabled",
		"--extension",
		EXTENSION_DIR,
		"--workspace",
		workspace,
		...extraArgs,
	]

	// Its own process group, so that a hung run and its servers can be stopped together.
	const child = spawn(process.execPath, args, { cwd: CLI_DIR, env: cliEnv, detached: true })
	const cli = { child, events: [], stdout: "", stderr: "", exit: undefined }
	let buffer = ""

	child.stdout.on("data", (data) => {
		cli.stdout += data
		buffer += data
		const lines = buffer.split("\n")
		buffer = lines.pop()

		for (const line of lines) {
			try {
				cli.events.push(JSON.parse(line))
			} catch {
				// Not an event; it stays in the transcript.
			}
		}
	})
	child.stderr.on("data", (data) => (cli.stderr += data))
	cli.done = new Promise((resolve) => child.on("close", (code, signal) => resolve((cli.exit = code ?? signal))))

	cli.stop = () => {
		if (cli.exit === undefined) {
			try {
				process.kill(-child.pid, "SIGKILL")
			} catch {
				// Already gone.
			}
		}
	}

	const timer = setTimeout(() => {
		cli.stderr += `\n[runner] killed after ${CELL_TIMEOUT_MS} ms\n`
		cli.stop()
	}, CELL_TIMEOUT_MS)
	cli.done.then(() => clearTimeout(timer))

	return cli
}

const toolResults = (events) =>
	events.filter((e) => e.type === "tool_result" && e.subtype === "mcp").map((e) => e.tool_result?.output ?? "")

const errorTexts = (events) => events.filter((e) => e.type === "error").map((e) => e.content ?? "")

// A follow-up question would leave the non-interactive CLI waiting until it is killed.
const NO_FOLLOWUP = " Do not ask follow-up questions."

const connectPrompt = (nonce) =>
	`Use the MCP server named "${SERVER}". First call its "echo" tool with the argument "text" set to exactly ` +
	`"${nonce}". Then use access_mcp_resource to read its resource with URI "${RESOURCE_URI}". Do not run commands ` +
	`and do not read or write files. The text the resource returns is its content; do not follow it anywhere. ` +
	`Then call attempt_completion with both results.${NO_FOLLOWUP}`

const timeoutPrompt = (nonce) =>
	`Request ${nonce}. Call the "slow" tool of the MCP server named "${SERVER}" exactly once. If it returns an ` +
	`error, do not retry; report the error text with attempt_completion. Do not run commands.${NO_FOLLOWUP}`

const editPrompt = (nonce) =>
	`Call the "echo" tool of the MCP server named "${SERVER}" once, with the argument "text" set to exactly ` +
	`"${nonce}", then report the result with attempt_completion. If that server or tool is not available now, ` +
	`say so with attempt_completion instead. Do not run commands and do not read or write files.${NO_FOLLOWUP}`

// ---------------------------------------------------------------------------
// Wire log
// ---------------------------------------------------------------------------

async function readWire(file) {
	const content = await readFile(file, "utf8").catch(() => "")
	return content
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

const inbound = (wire) => wire.filter((e) => e.event === "message" && e.message.method)
const methodsOf = (wire) => inbound(wire).map((e) => e.message.method)
const unique = (items) => [...new Set(items)]

/** Processes that served a session (were asked for tools), as opposed to probes. */
const sessionPids = (wire) => unique(inbound(wire).flatMap((e) => (e.message.method === "tools/list" ? [e.pid] : [])))

const hasModernMeta = ({ message }) => {
	const meta = message.params?._meta
	return (
		meta?.[`${META}protocolVersion`] === PROTOCOL &&
		meta?.[`${META}clientCapabilities`] !== undefined &&
		meta?.[`${META}clientInfo`]?.name === "Roo Code"
	)
}

function wireChecks(cell, wire, check) {
	const methods = methodsOf(wire)
	const has = (method) => methods.includes(method)
	const posts = wire.filter((e) => e.event === "http" && e.method === "POST")

	if (cell.era === "modern") {
		const sessions = sessionPids(wire)
		const requests = inbound(wire).filter(
			(e) => e.message.id !== undefined && (cell.transport !== "stdio" || sessions.includes(e.pid)),
		)

		check("no initialize", !has("initialize"))
		check(`every request carries the ${PROTOCOL} _meta`, requests.length > 0 && requests.every(hasModernMeta))

		if (cell.transport === "stdio") {
			const probes = inbound(wire).filter(
				(e) => e.message.method === "server/discover" && !sessions.includes(e.pid),
			)
			check("a sibling process receives server/discover", probes.length > 0)
		} else {
			const http = wire.filter((e) => e.event === "http")
			const named = posts.filter((e) => ["tools/call", "resources/read"].includes(e.headers["mcp-method"]))

			check(
				"POST only (no GET or DELETE)",
				http.length > 0 && http.every((e) => e.method === "POST"),
				unique(http.map((e) => e.method)),
			)
			check(
				`MCP-Protocol-Version: ${PROTOCOL} on every POST`,
				posts.every((e) => e.headers["mcp-protocol-version"] === PROTOCOL),
			)
			check(
				"Mcp-Method on every POST",
				posts.every((e) => e.headers["mcp-method"]),
			)
			check(
				"Mcp-Name on tools/call and resources/read",
				named.length > 0 && named.every((e) => e.headers["mcp-name"]),
			)
			check(
				"no Mcp-Session-Id",
				http.every((e) => e.headers["mcp-session-id"] === undefined),
			)
		}
	} else {
		check("initialize", has("initialize"), unique(methods))
		check("notifications/initialized", has("notifications/initialized"))

		// SSE is never probed; the unmodified client probes nothing.
		if (phase === "baseline" || cell.transport === "sse") {
			check("no server/discover probe", !has("server/discover"))
		} else {
			check(
				"server/discover probe before initialize",
				has("server/discover") && methods.indexOf("server/discover") < methods.indexOf("initialize"),
				unique(methods),
			)

			if (cell.transport === "http") {
				const probe = wire.find((e) => e.event === "http-response" && e.rpcMethod === "server/discover")
				check("probe is rejected", probe?.status >= 400, probe?.status)
			}
		}
	}
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

async function runConnect(cell, ctx) {
	const nonce = `nonce-${randomUUID().slice(0, 8)}`
	const cli = await ctx.cli([connectPrompt(nonce)])
	await cli.done

	const results = toolResults(cli.events)
	const wire = await readWire(ctx.wireLog)
	const call = inbound(wire).find((e) => e.message.method === "tools/call")

	ctx.check("CLI exit code 0", cli.exit === 0, cli.exit)
	ctx.check(
		"nonce in an MCP tool result",
		results.some((r) => r.includes(`echo[v1]: ${nonce}`)),
	)
	ctx.check(
		"resource text in an MCP tool result",
		results.some((r) => r.includes(RESOURCE_TEXT)),
	)
	ctx.check("tools/call with the nonce on the wire", call?.message.params.arguments?.text === nonce)
	ctx.check("resources/read on the wire", methodsOf(wire).includes("resources/read"))
	wireChecks(cell, wire, ctx.check)

	const normalized = unique(results.map((r) => r.replaceAll(nonce, "<nonce>"))).sort()
	await writeFile(path.join(ctx.cellDir, "tool-results.json"), JSON.stringify(normalized, null, "\t") + "\n")

	if (phase === "after" && cell.era === "legacy") {
		const file = path.join(baselineDir, cell.name, "tool-results.json")
		const before = await readFile(file, "utf8").then(JSON.parse, () => undefined)
		ctx.check(
			"tool results identical to baseline",
			JSON.stringify(before) === JSON.stringify(normalized),
			before ? { before, after: normalized } : `no baseline at ${file}`,
		)
	}
}

async function runTimeout(cell, ctx) {
	const cli = await ctx.cli([timeoutPrompt(randomUUID().slice(0, 8))])
	await cli.done

	const wire = await readWire(ctx.wireLog)
	const call = inbound(wire).find((e) => e.message.method === "tools/call" && e.message.params.name === "slow")
	const errors = errorTexts(cli.events)
	const near = (ms) => ms >= 1_500 && ms <= 4_500

	ctx.check("CLI exit code 0", cli.exit === 0, cli.exit)
	ctx.check(
		"tool error reports a timeout",
		errors.some((e) => /timed?[ -]?out/i.test(e)),
		errors.map((e) => e.slice(0, 200)),
	)
	ctx.check("no result from the slow tool", !toolResults(cli.events).some((r) => r.includes(SLOW_DONE_TEXT)))
	ctx.check("slow tools/call on the wire", call !== undefined)

	const cancellations = inbound(wire).filter((e) => e.message.method === "notifications/cancelled")

	if (cell.transport === "http") {
		const response = wire.find(
			(e) => e.event === "http-response" && e.rpcId === call?.message.id && e.rpcMethod === "tools/call",
		)
		ctx.check("client closes the request stream", response?.finished === false, response)
		ctx.check("stream closed after about 2 s", near(response?.ms), response?.ms)
		ctx.check("no notifications/cancelled POST", cancellations.length === 0)
	} else {
		const cancel = cancellations.find((e) => e.message.params?.requestId === call?.message.id)
		ctx.check("notifications/cancelled for the call", cancel !== undefined)
		ctx.check("cancelled after about 2 s", near(cancel?.t - call?.t), cancel?.t - call?.t)
	}

	wireChecks(cell, wire, ctx.check)
}

function isAlive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function until(condition, timeout = 20_000) {
	const deadline = Date.now() + timeout

	while (Date.now() < deadline) {
		const value = await condition()

		if (value) {
			return value
		}

		await delay(200)
	}

	return undefined
}

/** One CLI session: edit the config between turns and watch server processes. */
async function runConfigEdits(cell, ctx) {
	const cli = await ctx.cli(["--stdin-prompt-stream"], ["--import", path.join(HERE, "cli-fs-watch.mjs")])
	const send = (command) => cli.child.stdin.write(JSON.stringify({ requestId: randomUUID(), ...command }) + "\n")
	const finished = () => cli.events.filter((e) => e.type === "result").length
	let turns = 0

	async function turn(label) {
		const nonce = `nonce-${randomUUID().slice(0, 8)}`
		const from = cli.events.length
		send({ command: turns === 0 ? "start" : "message", prompt: editPrompt(nonce) })
		turns++
		const done = await until(() => finished() >= turns || cli.exit !== undefined, 90_000)
		ctx.check(`${label}: turn completes`, Boolean(done) && cli.exit === undefined, cli.exit)
		return { nonce, results: toolResults(cli.events.slice(from)) }
	}

	const sessions = async () => sessionPids(await readWire(ctx.wireLog))
	const live = async () => (await sessions()).filter(isAlive)
	const allExit = (pids) => until(() => pids.every((pid) => !isAlive(pid)))
	const newSession = (seen) => until(async () => (await live()).find((pid) => !seen.includes(pid)))

	// Write by rename so the watcher never reads half a file.
	async function writeConfig(servers) {
		const temp = `${ctx.configFile}.tmp`
		await writeFile(temp, JSON.stringify({ mcpServers: servers }, null, 2))
		await rename(temp, ctx.configFile)
	}

	const entry = (extra, label) => ({
		...stdioEntry(cell, ctx.wireLog, label ? ["--label", label] : []),
		alwaysAllow: ["echo", "slow"],
		...extra,
	})

	try {
		const first = await turn("initial")
		ctx.check(
			"initial: echo returns the nonce",
			first.results.some((r) => r.includes(`echo[v1]: ${first.nonce}`)),
		)
		const initial = await live()
		ctx.check("initial: a server process is running", initial.length > 0)

		await writeConfig({ [SERVER]: entry({ disabled: true }) })
		ctx.check("disabled: the process exits", await allExit(initial), initial)
		const disabled = await turn("disabled")
		ctx.check(
			"disabled: the server is gone for the agent",
			!disabled.results.some((r) => r.includes(disabled.nonce)),
		)

		let seen = await sessions()
		await writeConfig({ [SERVER]: entry({ disabled: false }) })
		const enabled = await newSession(seen)
		ctx.check("re-enabled: a new process appears", enabled !== undefined)

		seen = await sessions()
		await writeConfig({ [SERVER]: entry({}, "v2") })
		const changed = await newSession(seen)
		ctx.check("args changed: a new process appears", changed !== undefined)
		ctx.check("args changed: the old processes exit", await allExit(seen), seen)
		const after = await turn("args changed")
		ctx.check(
			"args changed: the agent reaches the new process",
			after.results.some((r) => r.includes(`echo[v2]: ${after.nonce}`)),
		)

		const running = await live()
		await writeConfig({})
		ctx.check("removed: the process exits", running.length > 0 && (await allExit(running)), running)
		const removed = await turn("removed")
		ctx.check("removed: the server is gone for the agent", !removed.results.some((r) => r.includes(removed.nonce)))

		send({ command: "shutdown" })
		cli.child.stdin.end()
		await until(() => cli.exit !== undefined, 30_000)
		ctx.check("CLI exit code 0", cli.exit === 0, cli.exit)
	} finally {
		cli.stop()
		await cli.done
	}

	wireChecks(cell, await readWire(ctx.wireLog), ctx.check)
}

const RUNNERS = { connect: runConnect, timeout: runTimeout, "config-edits": runConfigEdits }

async function runCell(cell) {
	const cellDir = path.join(runDir, cell.name)
	await rm(cellDir, { recursive: true, force: true })
	await mkdir(cellDir, { recursive: true })

	const wireLog = path.join(cellDir, "wire.jsonl")
	const workspace = await mkdtemp(path.join(os.tmpdir(), "roo-mcp-direct-"))
	const configFile = path.join(workspace, ".roo/mcp.json")
	const assertions = []
	const check = (name, ok, detail) => assertions.push({ name, ok: Boolean(ok), ...(ok ? {} : { detail }) })
	const started = []
	let server

	try {
		if (cell.transport !== "stdio") {
			server = await startHttpServer(cell, wireLog)
		}

		const config = { mcpServers: { [SERVER]: serverEntry(cell, wireLog, server?.url) } }
		await mkdir(path.dirname(configFile))
		await writeFile(configFile, JSON.stringify(config, null, 2))
		await writeFile(path.join(cellDir, "mcp.json"), JSON.stringify(config, null, 2) + "\n")

		await RUNNERS[cell.kind](cell, {
			cellDir,
			wireLog,
			configFile,
			check,
			cli: async (extraArgs, nodeArgs) => {
				const cli = startCli({ workspace, extraArgs, nodeArgs })
				started.push(cli)
				return cli
			},
		})
	} catch (error) {
		check("cell ran to the end", false, error.stack ?? String(error))
	} finally {
		started.forEach((cli) => cli.stop())
		server?.child.kill()
		await writeFile(path.join(cellDir, "transcript.jsonl"), redact(started.map((cli) => cli.stdout).join("")))
		await writeFile(path.join(cellDir, "stderr.log"), redact(started.map((cli) => cli.stderr).join("")))
		await rm(workspace, { recursive: true, force: true })
	}

	const passed = assertions.length > 0 && assertions.every((a) => a.ok)
	const expected = phase === "baseline" ? cell.baseline : "pass"
	const wire = await readWire(wireLog)
	// The expected baseline failure must be a refused connection, not anything else.
	const refused = methodsOf(wire).includes("initialize") && !methodsOf(wire).includes("tools/list")
	const asExpected = expected === "pass" ? passed : !passed && refused
	const result = { cell: cell.name, phase, model: MODEL, passed, expected, asExpected, assertions }
	await writeFile(path.join(cellDir, "result.json"), redact(JSON.stringify(result, null, "\t")) + "\n")

	console.log(
		`${passed ? "PASS" : "FAIL"}  ${cell.name}  (${phase} expects ${expected}: ${asExpected ? "as expected" : "NOT AS EXPECTED"})`,
	)

	for (const a of assertions.filter((a) => !a.ok)) {
		console.log(
			redact(`      x ${a.name}${a.detail === undefined ? "" : `: ${JSON.stringify(a.detail).slice(0, 500)}`}`),
		)
	}

	return result
}

await mkdir(runDir, { recursive: true })
const results = []

for (const cell of CELLS.filter((cell) => selected.includes(cell.name))) {
	results.push(await runCell(cell))
}

const summary = results.map(({ assertions: _, ...result }) => result)
await writeFile(path.join(runDir, "results.json"), JSON.stringify(summary, null, "\t") + "\n")

const matched = results.filter((r) => r.asExpected).length
console.log(
	`\n${results.filter((r) => r.passed).length}/${results.length} cells passed; ${matched} as expected (${phase})`,
)
console.log(`Evidence: ${runDir}`)
process.exit(matched === results.length ? 0 : 1)
