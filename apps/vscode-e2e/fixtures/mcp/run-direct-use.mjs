/**
 * Direct use of the MCP client through the real CLI, one cell per server setup.
 *
 * Run it through the shared heavy-step helper, from the repo root:
 *
 *   heavy.sh npx dotenvx run -f apps/vscode-e2e/.env.local -- \
 *     node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs --out mcp-evidence/after
 *
 * Options:
 *   --out <dir>       evidence directory (required)
 *   --cells a,b       run only these cells (default: all; --list prints them)
 *   --skip-build      reuse src/dist and apps/cli/dist
 *   --model <id>      OpenRouter model
 *   --phase <p>       "baseline" or "after" (default: "baseline" if --out is named so)
 *   --baseline <dir>  baseline evidence to compare legacy cells with
 *                     (default: the "baseline" directory next to --out)
 *
 * Exit code: 0 if every selected cell passed, 1 otherwise. On unmodified client code
 * the modern and timeout cells are expected to fail.
 */

import { execFileSync, spawn } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE_TEXT } from "./surface.mjs"

const fixtures = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(fixtures, "../../../..")
const cliEntry = path.join(repo, "apps/cli/dist/index.js")
const extensionDir = path.join(repo, "src/dist")
const SERVER = "fixture"
const RIPGREP_CONFIG = "/Users/b.c.nims/.claude/ripgreprc"
const TASK_TIMEOUT_MS = 240_000

const CELLS = {
	"modern-stdio": { kind: "echo", era: "modern", transport: "stdio" },
	"modern-http": { kind: "echo", era: "modern", transport: "http" },
	"legacy-stdio": { kind: "echo", era: "legacy", transport: "stdio" },
	"legacy-http": { kind: "echo", era: "legacy", transport: "http" },
	"legacy-sse": { kind: "echo", era: "legacy", transport: "sse" },
	"timeout-modern-http": { kind: "timeout", era: "modern", transport: "http" },
	"timeout-modern-stdio": { kind: "timeout", era: "modern", transport: "stdio" },
	"config-edits-legacy-stdio": { kind: "config", era: "legacy", transport: "stdio" },
	"config-edits-modern-stdio": { kind: "config", era: "modern", transport: "stdio" },
}

const CONFIG_TYPE = { stdio: "stdio", http: "streamable-http", sse: "sse" }

const { values: options } = parseArgs({
	options: {
		out: { type: "string" },
		cells: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		model: { type: "string", default: "anthropic/claude-haiku-4.5" },
		phase: { type: "string" },
		baseline: { type: "string" },
		list: { type: "boolean", default: false },
	},
})

if (options.list) {
	console.log(Object.keys(CELLS).join("\n"))
	process.exit(0)
}

function usage(message) {
	console.error(message)
	process.exit(2)
}

if (!options.out) {
	usage("--out <dir> is required")
}

const selected = options.cells ? options.cells.split(",") : Object.keys(CELLS)
const unknown = selected.filter((name) => !CELLS[name])

if (unknown.length) {
	usage(`Unknown cells: ${unknown.join(", ")}. Known: ${Object.keys(CELLS).join(", ")}`)
}

const apiKey = process.env.OPENROUTER_API_KEY

if (!apiKey) {
	usage("OPENROUTER_API_KEY is not set; run this under `npx dotenvx run -f apps/vscode-e2e/.env.local --`")
}

const outDir = path.resolve(options.out)
const phase = options.phase ?? (path.basename(outDir) === "baseline" ? "baseline" : "after")
const baselineDir = path.resolve(options.baseline ?? path.join(path.dirname(outDir), "baseline"))

// Only the CLI process gets the key: not the build, and not the fixture servers.
const baseEnv = { ...process.env, RIPGREP_CONFIG_PATH: RIPGREP_CONFIG }
delete baseEnv.OPENROUTER_API_KEY
delete baseEnv.NODE_ENV

const redact = (text) => text.split(apiKey).join("[REDACTED]")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const nonce = () => `nonce-${randomBytes(6).toString("hex")}`

async function until(condition, timeoutMs) {
	for (const end = Date.now() + timeoutMs; Date.now() < end; await sleep(100)) {
		const value = condition()

		if (value) {
			return value
		}
	}

	return undefined
}

function isAlive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

function readJsonl(file) {
	if (!fs.existsSync(file)) {
		return []
	}

	return fs
		.readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line)]
			} catch {
				return []
			}
		})
}

function build() {
	const log = path.join(outDir, "build.log")
	const flags = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]
	let output = ""

	for (const task of [
		["bundle", "--filter=roo-cline"],
		["build", "--filter=@roo-code/cli"],
	]) {
		const args = ["exec", "turbo", ...task, ...flags]
		console.log(`$ pnpm ${args.join(" ")}`)

		try {
			output += execFileSync("pnpm", args, { cwd: repo, env: baseEnv, encoding: "utf8", maxBuffer: 1 << 28 })
		} catch (error) {
			fs.writeFileSync(log, redact(`${output}${error.stdout}${error.stderr}`))
			console.error(`Build failed (exit ${error.status}), see ${log}`)
			process.exit(1)
		}
	}

	fs.writeFileSync(log, redact(output))
}

/** A fresh workspace holding only .roo/mcp.json, a private HOME, and the cell's evidence files. */
function createCellContext(name) {
	const dir = path.join(outDir, name)
	fs.mkdirSync(dir, { recursive: true })

	for (const file of ["transcript.jsonl", "stderr.log", "wire.jsonl", "mcp.json", "server-port.json"]) {
		fs.rmSync(path.join(dir, file), { force: true })
	}

	const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "roo-mcp-ws-")))
	const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "roo-mcp-home-")))
	fs.mkdirSync(path.join(workspace, ".roo"))

	return {
		name,
		dir,
		workspace,
		home,
		wire: path.join(dir, "wire.jsonl"),
		configPath: path.join(workspace, ".roo", "mcp.json"),
		checks: [],
		children: [],
		check(label, ok, detail) {
			this.checks.push({ name: label, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) })
			return Boolean(ok)
		},
	}
}

function writeConfig(context, mcpServers) {
	const text = JSON.stringify({ mcpServers }, null, "\t")
	const temporary = `${context.configPath}.tmp`
	fs.writeFileSync(temporary, text)
	fs.renameSync(temporary, context.configPath)
	fs.appendFileSync(path.join(context.dir, "mcp.json"), text + "\n")
}

const serverArgs = (context, cell, extra = []) => [
	path.join(fixtures, `${cell.era}-server.mjs`),
	"--transport",
	cell.transport,
	"--log",
	context.wire,
	"--slow-ms",
	"10000",
	...extra,
]

async function serverEntry(context, cell) {
	const common = { alwaysAllow: ["echo", "slow"], ...(cell.kind === "timeout" ? { timeout: 2 } : {}) }

	if (cell.transport === "stdio") {
		return { type: "stdio", command: process.execPath, args: serverArgs(context, cell), ...common }
	}

	const portFile = path.join(context.dir, "server-port.json")
	const child = spawn(process.execPath, serverArgs(context, cell, ["--port-file", portFile]), {
		env: baseEnv,
		stdio: ["ignore", "ignore", "pipe"],
	})
	context.children.push(child)
	child.stderr.on("data", (data) => fs.appendFileSync(path.join(context.dir, "stderr.log"), data))

	const info = await until(() => fs.existsSync(portFile) && readJsonl(portFile)[0], 10_000)

	if (!info) {
		throw new Error("the fixture server did not report a port")
	}

	return { type: CONFIG_TYPE[cell.transport], url: info.url, ...common }
}

function startCli(context, { prompt, stdinStream = false }) {
	const args = [
		...(stdinStream ? ["--import", pathToFileURL(path.join(fixtures, "cli-reload-preload.mjs")).href] : []),
		cliEntry,
		"--print",
		...(stdinStream ? ["--stdin-prompt-stream"] : ["--oneshot"]),
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--exit-on-error",
		"--provider",
		"openrouter",
		"--model",
		options.model,
		"--mode",
		"ask",
		"--reasoning-effort",
		"disabled",
		"--workspace",
		context.workspace,
		"--extension",
		extensionDir,
		...(prompt ? [prompt] : []),
	]

	const child = spawn(process.execPath, args, {
		cwd: context.workspace,
		env: {
			...baseEnv,
			HOME: context.home,
			OPENROUTER_API_KEY: apiKey,
			...(stdinStream ? { ROO_MCP_RELOAD_FILE: context.configPath } : {}),
		},
		stdio: [stdinStream ? "pipe" : "ignore", "pipe", "pipe"],
	})
	context.children.push(child)
	// A CLI that died early must show up as a failed check, not crash the runner with EPIPE.
	child.stdin?.on("error", () => {})

	const events = []
	let buffered = ""

	const record = (line) => {
		if (!line.trim()) {
			return
		}

		let event

		try {
			event = { at: Date.now(), ...JSON.parse(line) }
		} catch {
			event = { at: Date.now(), type: "raw", content: line }
		}

		events.push(event)
		fs.appendFileSync(path.join(context.dir, "transcript.jsonl"), redact(JSON.stringify(event)) + "\n")
	}

	child.stdout.setEncoding("utf8")
	child.stdout.on("data", (data) => {
		const lines = (buffered + data).split("\n")
		buffered = lines.pop()
		lines.forEach(record)
	})
	child.stderr.on("data", (data) => fs.appendFileSync(path.join(context.dir, "stderr.log"), redact(String(data))))

	const exited = new Promise((resolve) => {
		child.on("close", (code, signal) => {
			record(buffered)
			resolve(signal ?? code)
		})
	})

	/** Resolves with the CLI's exit code, killing it if it overruns. */
	const wait = async (timeoutMs) => {
		const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs)
		const code = await exited
		clearTimeout(timer)
		return code
	}

	return { child, events, wait }
}

const mcpResults = (events) =>
	events.filter((e) => e.type === "tool_result" && e.subtype === "mcp").map((e) => e.tool_result?.output ?? "")

const errorTexts = (events) => events.filter((e) => e.type === "error").map((e) => e.content ?? "")

const echoPrompt = (value) =>
	`Use the MCP server named "${SERVER}". Step 1: call its "echo" tool with the argument "text" set to exactly ` +
	`"${value}". Step 2: read the MCP resource with URI "fixture://greeting" from the same server. Step 3: finish ` +
	`with attempt_completion, quoting both results verbatim. Use no other tools. If the server or a tool is ` +
	`unavailable or fails, do not retry: finish with attempt_completion and say what failed.`

const timeoutPrompt =
	`Call the "slow" tool of the MCP server named "${SERVER}" exactly once, with no arguments. Do not retry if it ` +
	`fails. Then finish with attempt_completion, quoting the result or the error. If the server is unavailable, ` +
	`finish with attempt_completion and say so.`

function wireViews(context) {
	const records = readJsonl(context.wire)
	const messages = records.filter((r) => r.kind === "message")

	return {
		records,
		messages,
		http: records.filter((r) => r.kind === "http"),
		closes: records.filter((r) => r.kind === "http-close"),
		withMethod: (method) => messages.filter((r) => r.message.method === method),
	}
}

function checkModernWire(context, transport) {
	const { messages, http, closes, withMethod } = wireViews(context)
	const requests = messages.filter((r) => r.message.method && r.message.id !== undefined)

	const badMeta = requests.filter((r) => {
		const meta = r.message.params?._meta ?? {}
		return !(
			meta["io.modelcontextprotocol/protocolVersion"] === "2026-07-28" &&
			meta["io.modelcontextprotocol/clientCapabilities"] &&
			meta["io.modelcontextprotocol/clientInfo"]?.name === "Roo Code"
		)
	})

	context.check(
		"wire: every request carries the 2026-07-28 _meta envelope from Roo Code",
		requests.length > 0 && badMeta.length === 0,
		badMeta.length ? badMeta.map((r) => r.message.method) : `${requests.length} requests`,
	)
	context.check("wire: no initialize", messages.length > 0 && withMethod("initialize").length === 0)

	if (transport === "stdio") {
		const callPids = new Set(withMethod("tools/call").map((r) => r.pid))
		const probePids = withMethod("server/discover")
			.map((r) => r.pid)
			.filter((pid) => !callPids.has(pid))

		context.check("wire: a sibling process receives server/discover", probePids.length > 0, probePids)
		context.check("wire: the session process receives tools/call", callPids.size > 0, [...callPids])
		return
	}

	const methods = [...new Set(http.map((r) => r.method))]
	context.check("wire: POST only (no GET or DELETE)", methods.join() === "POST", methods)
	context.check(
		"wire: MCP-Protocol-Version 2026-07-28 and Mcp-Method on every POST",
		http.length > 0 &&
			http.every((r) => r.headers["mcp-protocol-version"] === "2026-07-28" && r.headers["mcp-method"]),
	)

	const named = http.filter((r) => ["tools/call", "resources/read"].includes(r.headers["mcp-method"]))
	context.check(
		"wire: Mcp-Name on tools/call and resources/read",
		named.length && named.every((r) => r.headers["mcp-name"]),
	)
	context.check(
		"wire: no Mcp-Session-Id",
		http.length > 0 &&
			!http.some((r) => r.headers["mcp-session-id"]) &&
			!closes.some((r) => r.responseHeaders?.["mcp-session-id"]),
	)
}

function checkLegacyWire(context, transport) {
	const { http, closes, withMethod } = wireViews(context)
	const [initialize] = withMethod("initialize")
	const [probe] = withMethod("server/discover")

	context.check("wire: initialize received", initialize)
	context.check("wire: notifications/initialized received", withMethod("notifications/initialized").length > 0)

	if (phase === "baseline" || transport === "sse") {
		context.check("wire: no server/discover probe", initialize && !probe)
		return
	}

	context.check("wire: server/discover probe before initialize", probe && initialize && probe.ts <= initialize.ts)

	if (transport === "http") {
		const probeRequest = http.find(
			(r) => r.headers["mcp-method"] === "server/discover" || r.request === probe?.request,
		)
		const status = closes.find((r) => r.request === probeRequest?.request)?.status
		context.check("wire: the probe is rejected with a 4xx", status >= 400 && status < 500, status)
	}
}

/** For legacy cells after the change: the MCP results must be the same as on baseline. */
function checkSameAsBaseline(context, events, value) {
	const normalise = (list, token) => [...new Set(list.map((text) => text.split(token).join("<nonce>")))].sort()
	const resultFile = path.join(baselineDir, context.name, "result.json")

	if (!fs.existsSync(resultFile)) {
		context.check("transcript: identical to baseline", false, `no baseline result at ${resultFile}`)
		return
	}

	const baseline = JSON.parse(fs.readFileSync(resultFile, "utf8"))
	const before = normalise(
		mcpResults(readJsonl(path.join(baselineDir, context.name, "transcript.jsonl"))),
		baseline.nonce,
	)
	const after = normalise(mcpResults(events), value)

	context.check(
		"transcript: identical to baseline (MCP tool results)",
		baseline.status === "PASS" && JSON.stringify(before) === JSON.stringify(after),
		{ baselineStatus: baseline.status, before, after },
	)
}

async function runOneShot(context, cell) {
	writeConfig(context, { [SERVER]: await serverEntry(context, cell) })

	const value = nonce()
	const cli = startCli(context, { prompt: cell.kind === "timeout" ? timeoutPrompt : echoPrompt(value) })
	const code = await cli.wait(TASK_TIMEOUT_MS)
	context.check("cli: exit code 0", code === 0, code)

	const results = mcpResults(cli.events)

	if (cell.kind === "echo") {
		context.check(
			"transcript: nonce in the echo tool result",
			results.some((r) => r.includes(`echo: ${value}`)),
		)
		context.check(
			"transcript: resource text in a result",
			results.some((r) => r.includes(RESOURCE_TEXT)),
		)

		if (cell.era === "modern") {
			checkModernWire(context, cell.transport)
		} else {
			checkLegacyWire(context, cell.transport)

			if (phase === "after") {
				checkSameAsBaseline(context, cli.events, value)
			}
		}

		return value
	}

	const errors = errorTexts(cli.events)
	context.check(
		"transcript: the tool call ends in a timeout error",
		errors.some((e) => /executing MCP tool[\s\S]*(timed out|timeout)/i.test(e)),
		errors,
	)
	context.check("transcript: no successful slow result", !results.some((r) => r.includes("slow: finished")))

	const { messages, closes, withMethod } = wireViews(context)
	const call = withMethod("tools/call").find((r) => r.message.params?.name === "slow")
	context.check("wire: tools/call for slow received", call)

	const cancelled = withMethod("notifications/cancelled")
	const end =
		cell.transport === "http"
			? closes.find((r) => r.request === call?.request && r.aborted)
			: cancelled.find((r) => r.pid === call?.pid && r.message.params?.requestId === call?.message.id)
	const elapsed = call && end ? end.ts - call.ts : undefined

	context.check(
		cell.transport === "http"
			? "wire: the client closes the request stream after about 2 s"
			: "wire: notifications/cancelled after about 2 s",
		elapsed >= 1500 && elapsed < 6000,
		{ elapsedMs: elapsed },
	)

	if (cell.transport === "http") {
		context.check("wire: no notifications/cancelled POST", messages.length > 0 && cancelled.length === 0)
	}

	checkModernWire(context, cell.transport)
	return value
}

/**
 * One CLI session kept open while .roo/mcp.json is edited: change args, disable,
 * re-enable, remove. The model is asked to echo before, after the reconnect, and
 * after the removal.
 */
async function runConfigEdits(context, cell) {
	const base = await serverEntry(context, cell)
	const entry = (tag, extra = {}) => ({
		[SERVER]: { ...base, args: serverArgs(context, cell, ["--tag", tag]), ...extra },
	})

	const starts = () => readJsonl(context.wire).filter((r) => r.event === "start")

	/** The session process (not a probe) started with this tag, once it has listed everything. */
	const connected = (tag, ignore = []) =>
		until(() => {
			const records = readJsonl(context.wire)
			const tagged = records.filter((r) => r.event === "start" && r.argv.includes(tag) && !ignore.includes(r.pid))

			return tagged.find((start) =>
				records.some((r) => r.pid === start.pid && r.message?.method === "resources/templates/list"),
			)?.pid
		}, 20_000)

	const exits = (pid) => until(() => pid && !isAlive(pid), 15_000)

	const staysDown = async () => {
		const count = starts().length
		await sleep(3000)
		return starts().length === count && starts().every((r) => !isAlive(r.pid))
	}

	writeConfig(context, entry("v1"))
	const cli = startCli(context, { stdinStream: true })
	const send = (command) => cli.child.stdin.write(JSON.stringify(command) + "\n")

	/** Sends a prompt and waits for the task to complete; returns the events it produced. */
	let turns = 0
	const ask = async (command, value) => {
		const from = cli.events.length
		send({ command, requestId: `turn-${++turns}`, prompt: echoPrompt(value) })
		const done = await until(
			() => cli.events.slice(from).some((e) => e.type === "result") || cli.child.exitCode !== null,
			TASK_TIMEOUT_MS,
		)
		await sleep(500)
		context.check(`turn ${turns}: the task completes`, done && cli.child.exitCode === null)
		return cli.events.slice(from)
	}

	const [first, second, third] = [nonce(), nonce(), nonce()]

	try {
		const firstPid = await connected("v1")

		if (!context.check("start: the server connects", firstPid)) {
			return first
		}

		let events = await ask("start", first)
		context.check(
			"start: echo works",
			mcpResults(events).some((r) => r.includes(`echo: ${first}`)),
		)

		writeConfig(context, entry("v2"))
		context.check("change args: the old process exits", await exits(firstPid), firstPid)
		const secondPid = await connected("v2")
		context.check("change args: a new process connects", secondPid, secondPid)

		events = await ask("message", second)
		context.check(
			"change args: echo works again",
			mcpResults(events).some((r) => r.includes(`echo: ${second}`)),
		)
		context.check(
			"change args: the new process received the call",
			wireViews(context)
				.withMethod("tools/call")
				.some((r) => r.pid === secondPid && r.message.params?.arguments?.text === second),
		)

		writeConfig(context, entry("v2", { disabled: true }))
		context.check("disabled: the process exits", await exits(secondPid), secondPid)
		context.check("disabled: no new process appears", await staysDown())

		writeConfig(context, entry("v3"))
		const thirdPid = await connected("v3")
		context.check("re-enabled: a new process connects", thirdPid, thirdPid)

		writeConfig(context, {})
		context.check("removed: the process exits", await exits(thirdPid), thirdPid)
		context.check("removed: no new process appears", await staysDown())

		const callsBefore = wireViews(context).withMethod("tools/call").length
		events = await ask("message", third)
		context.check("removed: no MCP result for a new echo", !mcpResults(events).some((r) => r.includes(third)))
		context.check(
			"removed: no tools/call reaches a server",
			wireViews(context).withMethod("tools/call").length === callsBefore,
		)

		return first
	} finally {
		if (cli.child.exitCode === null) {
			send({ command: "shutdown", requestId: "shutdown" })
			cli.child.stdin.end()
		}

		const code = await cli.wait(30_000)
		context.check("cli: exit code 0", code === 0, code)

		if (cell.era === "modern") {
			context.check("wire: no initialize", wireViews(context).withMethod("initialize").length === 0)
		}
	}
}

async function runCell(name) {
	const cell = CELLS[name]
	const context = createCellContext(name)
	const startedAt = Date.now()
	let value

	try {
		value = await (cell.kind === "config" ? runConfigEdits : runOneShot)(context, cell)
	} catch (error) {
		context.check("runner: completed without an exception", false, redact(String(error.stack ?? error)))
	} finally {
		for (const child of context.children) {
			if (child.exitCode === null && child.signalCode === null) {
				child.kill()
			}
		}

		await sleep(500)

		// Every process in the wire log was started by this cell.
		const leftover = [...new Set(readJsonl(context.wire).map((r) => r.pid))].filter(isAlive)
		context.check("cleanup: no fixture process outlives the cell", leftover.length === 0, leftover)
		leftover.forEach((pid) => process.kill(pid))

		for (const directory of [context.workspace, context.home]) {
			fs.rmSync(directory, { recursive: true, force: true })
		}
	}

	const result = {
		cell: name,
		status: context.checks.every((c) => c.ok) ? "PASS" : "FAIL",
		phase,
		nonce: value,
		durationMs: Date.now() - startedAt,
		checks: context.checks,
	}
	fs.writeFileSync(path.join(context.dir, "result.json"), redact(JSON.stringify(result, null, "\t")) + "\n")

	console.log(`${result.status} ${name} (${Math.round(result.durationMs / 1000)}s)`)

	for (const check of result.checks) {
		const detail = check.ok || check.detail === undefined ? "" : ` -> ${JSON.stringify(check.detail).slice(0, 600)}`
		console.log(`  ${check.ok ? "ok  " : "FAIL"} ${check.name}${redact(detail)}`)
	}

	return result
}

fs.mkdirSync(outDir, { recursive: true })

if (!options["skip-build"]) {
	build()
}

for (const file of [cliEntry, path.join(extensionDir, "extension.js")]) {
	if (!fs.existsSync(file)) {
		usage(`${file} does not exist; run without --skip-build`)
	}
}

const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim()
const summaryFile = path.join(outDir, "summary.json")
const previous = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, "utf8")) : { cells: {} }
const bundle = path.join(extensionDir, "extension.js")

const summary = {
	phase,
	head: git("rev-parse", "HEAD"),
	uncommittedSource: git("status", "--porcelain", "--", "src", "packages", "apps/cli") !== "",
	model: options.model,
	bundle: {
		path: path.relative(repo, bundle),
		sha256: createHash("sha256").update(fs.readFileSync(bundle)).digest("hex"),
		builtAt: fs.statSync(bundle).mtime.toISOString(),
	},
	cells: previous.cells,
}

for (const name of selected) {
	const { status, durationMs, checks, nonce: value } = await runCell(name)
	summary.cells[name] = {
		status,
		head: summary.head,
		bundleSha256: summary.bundle.sha256,
		durationMs,
		nonce: value,
		failed: checks.filter((c) => !c.ok).map((c) => c.name),
	}
	fs.writeFileSync(summaryFile, redact(JSON.stringify(summary, null, "\t")) + "\n")
}

const failed = selected.filter((name) => summary.cells[name].status !== "PASS")
console.log(`\n${selected.length - failed.length}/${selected.length} cells passed. Summary: ${summaryFile}`)

if (phase === "baseline") {
	console.log("Baseline expectation: legacy cells pass; modern and timeout cells fail to connect.")
}

process.exit(failed.length ? 1 : 0)
