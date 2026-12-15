#!/usr/bin/env node
// Direct use of the real MCP client through apps/cli, against the fixture servers.
//
//   node run-direct-use.mjs <outDir> [--cell <name>]... [--expect baseline|after]
//                           [--skip-build] [--list]
//
// Builds the extension bundle and the CLI, then runs each cell through
// _shared/heavy.sh with the OpenRouter key loaded by dotenvx. Each cell writes
// <outDir>/<cell>/{transcript.jsonl,stderr.txt,wire.jsonl,mcp.json,result.json};
// <outDir>/summary.{json,md} collect the results. Exit 1 if any cell fails.
//
// --expect selects the wire expectations for the legacy cells: "after" (default)
// requires the server/discover probe, "baseline" requires that there is none.
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { setTimeout as sleep } from "node:timers/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE, RESOURCE_TEXT } from "./shared.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../../..")
const HEAVY = process.env.HEAVY_SH ?? path.resolve(ROOT, "../_shared/heavy.sh")
const ENV_FILE = path.join(ROOT, "apps/vscode-e2e/.env.local")
const CLI = path.join(ROOT, "apps/cli/dist/index.js")
const EXTENSION = path.join(ROOT, "src/dist")
const RIPGREPRC = "/Users/b.c.nims/.claude/ripgreprc"
const MODEL = process.env.MCP_CELL_MODEL ?? "openai/gpt-4.1"
const CELL_TIMEOUT_MS = Number(process.env.MCP_CELL_TIMEOUT_MS ?? 5 * 60_000)
const PROTOCOL = "2026-07-28"
const META = "io.modelcontextprotocol/"

const CELLS = {
	"modern-stdio": { era: "modern", transport: "stdio" },
	"modern-http": { era: "modern", transport: "http" },
	"legacy-stdio": { era: "legacy", transport: "stdio" },
	"legacy-http": { era: "legacy", transport: "http" },
	"legacy-sse": { era: "legacy", transport: "sse" },
	"timeout-modern-http": { era: "modern", transport: "http", timeout: true },
	"timeout-modern-stdio": { era: "modern", transport: "stdio", timeout: true },
	// A legacy server, so that the cell means the same on baseline and after.
	"config-edits": { era: "legacy", transport: "stdio", configEdits: true },
}

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		cell: { type: "string", multiple: true },
		expect: { type: "string", default: "after" },
		"skip-build": { type: "boolean", default: false },
		list: { type: "boolean", default: false },
		// Internal: run one cell. Set by the outer process, under heavy.sh and dotenvx.
		inner: { type: "string" },
	},
})

if (flags.list) {
	console.log(Object.keys(CELLS).join("\n"))
	process.exit(0)
}

const outDir = positionals[0] && path.resolve(positionals[0])
const selected = flags.cell ?? Object.keys(CELLS)
const unknown = selected.filter((name) => !CELLS[name])

if (!outDir || unknown.length || !["baseline", "after"].includes(flags.expect)) {
	console.error(
		"usage: run-direct-use.mjs <outDir> [--cell <name>]... [--expect baseline|after] [--skip-build] [--list]",
	)
	console.error(unknown.length ? `unknown cell(s): ${unknown.join(", ")}` : `cells: ${Object.keys(CELLS).join(", ")}`)
	process.exit(64)
}

const childEnv = () => {
	const env = { ...process.env, RIPGREP_CONFIG_PATH: RIPGREPRC, USE_BUILTIN_RIPGREP: "0" }

	// The hub switches its config watchers off under NODE_ENV=test.
	if (env.NODE_ENV === "test") {
		delete env.NODE_ENV
	}

	return env
}

// ---------------------------------------------------------------------------
// Outer: build, then one heavy.sh invocation per cell.

function heavy(args) {
	console.log(`\n$ heavy.sh ${args.join(" ")}`)
	return spawnSync(HEAVY, args, { cwd: ROOT, env: childEnv(), stdio: "inherit" }).status
}

async function main() {
	fs.mkdirSync(outDir, { recursive: true })

	if (!flags["skip-build"]) {
		const turbo = ["pnpm", "exec", "turbo"]
		const turboFlags = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]

		for (const task of [["bundle"], ["build", "--filter=@roo-code/cli"]]) {
			const status = heavy([...turbo, ...task, ...turboFlags])

			if (status !== 0) {
				console.error(`build failed: turbo ${task.join(" ")} exited ${status}`)
				process.exit(1)
			}
		}
	}

	const results = []

	for (const name of selected) {
		const cellDir = path.join(outDir, name)

		// Keep an earlier run of the cell instead of appending to its wire log.
		if (fs.existsSync(cellDir)) {
			fs.renameSync(cellDir, `${cellDir}.prev-${Date.now()}`)
		}

		fs.mkdirSync(cellDir, { recursive: true })

		const self = fileURLToPath(import.meta.url)
		const status = heavy(
			["npx", "dotenvx", "run", "-f", ENV_FILE, "--", "node", self, outDir].concat([
				"--inner",
				name,
				"--expect",
				flags.expect,
			]),
		)
		const resultFile = path.join(cellDir, "result.json")
		const result = fs.existsSync(resultFile)
			? JSON.parse(fs.readFileSync(resultFile, "utf8"))
			: { cell: name, pass: false, checks: [], error: `no result written (exit ${status})` }

		results.push(result)
	}

	const bundle = path.join(EXTENSION, "extension.js")
	const summary = {
		expect: flags.expect,
		model: MODEL,
		head: spawnSync("git", ["rev-parse", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim(),
		bundleSha256: fs.existsSync(bundle) ? createHash("sha256").update(fs.readFileSync(bundle)).digest("hex") : null,
		results,
	}
	const lines = [
		`# Direct use (${summary.expect} expectations)`,
		"",
		`HEAD ${summary.head}, bundle sha256 ${summary.bundleSha256}, model ${MODEL}`,
		"",
		"| Cell | Result | Failed checks |",
		"|---|---|---|",
		...results.map((r) => {
			const failed = r.checks.filter((c) => !c.ok).map((c) => c.name)
			return `| ${r.cell} | ${r.pass ? "PASS" : "FAIL"} | ${[r.error?.split("\n")[0], ...failed].filter(Boolean).join("; ")} |`
		}),
		"",
	]

	// A partial run must not overwrite the summary of a full one.
	const suffix = flags.cell ? `-${selected.join("+")}` : ""
	fs.writeFileSync(path.join(outDir, `summary${suffix}.json`), JSON.stringify(summary, null, 2) + "\n")
	fs.writeFileSync(path.join(outDir, `summary${suffix}.md`), lines.join("\n"))
	console.log("\n" + lines.join("\n"))
	process.exit(results.every((r) => r.pass) ? 0 : 1)
}

// ---------------------------------------------------------------------------
// Inner: one cell.

function redact(text) {
	const key = process.env.OPENROUTER_API_KEY

	return (key ? text.split(key).join("[REDACTED]") : text).replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")
}

const jsonLines = (text) =>
	text.split("\n").flatMap((line) => {
		try {
			return line.startsWith("{") ? [JSON.parse(line)] : []
		} catch {
			return []
		}
	})

const readWire = (file) => (fs.existsSync(file) ? jsonLines(fs.readFileSync(file, "utf8")) : [])

async function until(label, predicate, timeoutMs) {
	const deadline = Date.now() + timeoutMs

	for (;;) {
		const value = predicate()

		if (value) {
			return value
		}

		if (Date.now() > deadline) {
			throw new Error(`timed out after ${timeoutMs} ms waiting for ${label}`)
		}

		await sleep(200)
	}
}

async function startHttpFixture(args) {
	const child = spawn(process.execPath, args, { env: childEnv(), stdio: ["ignore", "pipe", "inherit"] })
	let stdout = ""
	child.stdout.on("data", (chunk) => (stdout += chunk))
	const listening = await until("the fixture to listen", () => jsonLines(stdout)[0], 15_000)

	return { child, url: listening.url }
}

function startCli(workspace, mode, prompt) {
	const preload = mode === "session" ? ["--import", pathToFileURL(path.join(HERE, "cli-fs-watch.mjs")).href] : []
	const modeArgs = mode === "session" ? ["--stdin-prompt-stream"] : ["--oneshot"]
	const args = [
		...preload,
		CLI,
		"--print",
		...modeArgs,
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--exit-on-error",
		"--extension",
		EXTENSION,
		"--workspace",
		workspace,
		"--provider",
		"openrouter",
		"--model",
		MODEL,
		"--reasoning-effort",
		"disabled",
		"--mode",
		"code",
		...(prompt ? [prompt] : []),
	]
	// Its own process group, so that a timeout also stops the stdio servers it started.
	const child = spawn(process.execPath, args, { cwd: workspace, env: childEnv(), detached: true })
	const cli = { child, stdout: "", stderr: "", exit: null, timedOut: false }

	child.stdout.on("data", (chunk) => (cli.stdout += chunk))
	child.stderr.on("data", (chunk) => (cli.stderr += chunk))

	if (mode !== "session") {
		child.stdin.end()
	}

	const kill = () => {
		try {
			process.kill(-child.pid, "SIGKILL")
		} catch {
			// Already gone.
		}
	}
	const timer = setTimeout(() => {
		cli.timedOut = true
		kill()
	}, CELL_TIMEOUT_MS)

	cli.kill = kill
	cli.done = new Promise((resolve) =>
		child.on("close", (code, signal) => {
			clearTimeout(timer)
			cli.exit = code ?? signal
			resolve()
		}),
	)

	return cli
}

const taskPrompt = (nonce) =>
	[
		'This is a protocol test of the MCP server named "fixture". Do exactly these steps and nothing else.',
		`1. Call its tool "echo" with the argument text set to "${nonce}".`,
		`2. Read the resource with URI "${RESOURCE.uri}" from that server.`,
		"3. Call attempt_completion, quoting the tool result and the resource text.",
		"Do not read files or run commands. If a step fails, report the error in attempt_completion and do not retry.",
	].join("\n")

const slowPrompt = [
	'This is a protocol test of the MCP server named "fixture". Do exactly these steps and nothing else.',
	'1. Call its tool "slow" exactly once, with no arguments.',
	"2. Call attempt_completion, quoting the result or the error message exactly.",
	"Do not read files or run commands. Never call the tool a second time, even if it fails.",
].join("\n")

async function runCell(name, out) {
	const cell = CELLS[name]
	const cellDir = path.join(out, name)
	const wireFile = path.join(cellDir, "wire.jsonl")
	const checks = []
	const check = (label, ok, detail) => checks.push({ name: label, ok: Boolean(ok), ...(detail && { detail }) })
	const nonce = `nonce-${randomBytes(6).toString("hex")}`
	const startedAt = new Date().toISOString()
	let workspace, fixture, cli, error

	try {
		if (!process.env.OPENROUTER_API_KEY) {
			throw new Error("OPENROUTER_API_KEY is not set (run through dotenvx)")
		}

		workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "roo-mcp-cell-")))
		const configFile = path.join(workspace, ".roo", "mcp.json")
		fs.mkdirSync(path.dirname(configFile))

		const server = path.join(HERE, `${cell.era}-server.mjs`)
		const serverArgs = (tag) => [server, "--transport", cell.transport, "--log", wireFile, "--tag", tag]
		const common = { alwaysAllow: ["echo", "slow"], ...(cell.timeout && { timeout: 2 }) }
		const writeConfig = (mcpServers) => {
			const text = JSON.stringify({ mcpServers }, null, 2) + "\n"
			fs.writeFileSync(configFile, text)
			fs.writeFileSync(path.join(cellDir, "mcp.json"), text)
			fs.appendFileSync(
				path.join(cellDir, "config-history.jsonl"),
				JSON.stringify({ ts: Date.now(), mcpServers }) + "\n",
			)
		}
		const stdioEntry = (tag, extra) => ({
			command: process.execPath,
			args: serverArgs(tag),
			...common,
			...extra,
		})

		if (cell.transport === "stdio") {
			writeConfig({ fixture: stdioEntry("v1") })
		} else {
			fixture = await startHttpFixture(serverArgs("v1"))
			const type = cell.transport === "http" ? "streamable-http" : "sse"
			writeConfig({ fixture: { type, url: fixture.url, ...common } })
		}

		if (cell.configEdits) {
			cli = startCli(workspace, "session")
			await runConfigEdits({ cli, nonce, wireFile, writeConfig, stdioEntry, check })
		} else {
			cli = startCli(workspace, "oneshot", cell.timeout ? slowPrompt : taskPrompt(nonce))
		}

		await cli.done
		check("CLI exit code 0", cli.exit === 0 && !cli.timedOut, cli.timedOut ? "cell timeout" : `exit ${cli.exit}`)

		const events = jsonLines(cli.stdout)
		const wire = readWire(wireFile)
		check(
			"task produced a result",
			events.some((e) => e.type === "result"),
		)

		if (cell.timeout) {
			checkTimeout(cell, events, wire, check)
		} else if (!cell.configEdits) {
			checkToolAndResource(events, nonce, check)
			checkWire(cell, wire, check)
		}
	} catch (caught) {
		error = redact(String(caught?.stack ?? caught))
	} finally {
		if (cli && cli.exit === null) {
			cli.kill()
			await cli.done
		}

		fixture?.child.kill("SIGTERM")

		if (cli) {
			fs.writeFileSync(path.join(cellDir, "transcript.jsonl"), redact(cli.stdout))
			fs.writeFileSync(path.join(cellDir, "stderr.txt"), redact(cli.stderr))
		}

		if (fs.existsSync(wireFile)) {
			fs.writeFileSync(wireFile, redact(fs.readFileSync(wireFile, "utf8")))
		}

		if (workspace) {
			fs.rmSync(workspace, { recursive: true, force: true })
		}
	}

	const pass = !error && checks.length > 0 && checks.every((c) => c.ok)
	const result = { cell: name, pass, expect: flags.expect, startedAt, nonce, checks, ...(error && { error }) }
	fs.writeFileSync(path.join(cellDir, "result.json"), redact(JSON.stringify(result, null, 2)) + "\n")

	for (const c of checks) {
		console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail ? ` (${c.detail})` : ""}`)
	}

	console.log(`${name}: ${pass ? "PASS" : "FAIL"}${error ? `\n${error}` : ""}`)
	process.exit(pass ? 0 : 1)
}

// ---------------------------------------------------------------------------
// Checks.

const toolResults = (events) =>
	events.filter((e) => e.type === "tool_result" && e.subtype === "mcp").map((e) => String(e.tool_result?.output))

function checkToolAndResource(events, nonce, check) {
	const results = toolResults(events)
	check(
		"nonce in an MCP tool result",
		results.some((r) => r.includes(`echo: ${nonce}`)),
	)
	check(
		"resource text in an MCP result",
		results.some((r) => r.includes(RESOURCE_TEXT)),
	)
}

const received = (wire) => wire.filter((e) => e.event === "in" && e.message?.method)
const requests = (wire) => received(wire).filter((e) => e.message.id !== undefined)
const has = (entries, method) => entries.some((e) => e.message.method === method)

function checkWire(cell, wire, check) {
	const inbound = received(wire)

	for (const method of ["tools/list", "resources/list", "resources/templates/list"]) {
		check(`wire: ${method}`, has(inbound, method))
	}

	if (cell.era === "modern") {
		checkModern(cell, wire, check)
		return
	}

	const initialized = has(inbound, "initialize") && has(inbound, "notifications/initialized")
	check("wire: initialize and notifications/initialized", initialized)

	if (cell.transport === "sse" || flags.expect === "baseline") {
		check("wire: no server/discover probe", !has(inbound, "server/discover"))
		return
	}

	const probe = inbound.findIndex((e) => e.message.method === "server/discover")
	const init = inbound.findIndex((e) => e.message.method === "initialize")
	check("wire: server/discover probe before initialize", probe !== -1 && probe < init)

	if (cell.transport === "http") {
		check(
			"wire: probe rejected",
			wire.some((e) => e.event === "http-close" && e.rpcMethod === "server/discover" && e.status >= 400),
		)
	}
}

function checkModern(cell, wire, check) {
	const all = requests(wire)
	const sessionPid = all.find((e) => e.message.method === "tools/call")?.pid
	const session = all.filter((e) => e.pid === sessionPid)
	const enveloped = (e) => {
		const meta = e.message.params?._meta
		return (
			meta?.[`${META}protocolVersion`] === PROTOCOL &&
			meta?.[`${META}clientCapabilities`] !== undefined &&
			meta?.[`${META}clientInfo`]?.name === "Roo Code"
		)
	}

	check(
		`wire: every session request carries the ${PROTOCOL} _meta envelope from "Roo Code"`,
		session.length > 0 && session.every(enveloped),
	)
	check("wire: no initialize", !has(received(wire), "initialize"))

	if (cell.transport === "stdio") {
		check(
			"wire: a sibling process received server/discover",
			sessionPid !== undefined && all.some((e) => e.pid !== sessionPid && e.message.method === "server/discover"),
		)
		return
	}

	const http = wire.filter((e) => e.event === "http")
	const named = ["tools/call", "resources/read"]

	check("wire: POST only", http.length > 0 && http.every((e) => e.method === "POST"))
	check("wire: no Mcp-Session-Id", http.length > 0 && http.every((e) => !e.headers["mcp-session-id"]))
	check(
		"wire: MCP-Protocol-Version, Mcp-Method and Mcp-Name headers",
		all.length > 0 &&
			all.every(
				({ message, http: { headers = {} } = {} }) =>
					headers["mcp-protocol-version"] === PROTOCOL &&
					headers["mcp-method"] === message.method &&
					(!named.includes(message.method) || Boolean(headers["mcp-name"])),
			),
	)
}

function checkTimeout(cell, events, wire, check) {
	const call = requests(wire).find((e) => e.message.method === "tools/call" && e.message.params?.name === "slow")
	const inTime = (e) => e && e.ts - call.ts >= 1_500 && e.ts - call.ts <= 6_000
	const after = (e) => (e && call ? `${e.ts - call.ts} ms after the call` : "not seen")

	check("wire: tools/call slow received", call)
	check(
		"transcript: timeout error",
		events.some((e) => e.type === "error" && /tim(ed)?[ _-]?out/i.test(String(e.content))),
	)
	check("transcript: no result from the slow tool", !toolResults(events).some((r) => r.includes("slow finished")))

	const cancelled = received(wire).filter((e) => e.message.method === "notifications/cancelled")

	if (cell.transport === "http") {
		const close = wire.find(
			(e) =>
				e.event === "http-close" &&
				e.pid === call?.pid &&
				e.rpcMethod === "tools/call" &&
				e.rpcId === call?.message.id,
		)
		check(
			"wire: client closed the request stream after about 2 s",
			close && !close.completed && inTime(close),
			after(close),
		)
		check("wire: no notifications/cancelled", call && cancelled.length === 0)
	} else {
		const cancel = cancelled.find((e) => e.pid === call?.pid && e.message.params?.requestId === call?.message.id)
		check("wire: notifications/cancelled after about 2 s", inTime(cancel), after(cancel))
	}
}

async function runConfigEdits({ cli, nonce, wireFile, writeConfig, stdioEntry, check }) {
	const send = (command) => cli.child.stdin.write(JSON.stringify(command) + "\n")
	const results = () => jsonLines(cli.stdout).filter((e) => e.type === "result").length
	const alive = (pid) => {
		try {
			process.kill(pid, 0)
			return true
		} catch {
			return false
		}
	}
	const running = () => {
		if (cli.exit !== null) {
			throw new Error(`the CLI exited early (${cli.exit})`)
		}
	}
	// The process started with this tag that the client is using: it was asked for tools.
	const connected = (tag) =>
		until(
			`a connected server process tagged ${tag}`,
			() => {
				running()
				const wire = readWire(wireFile)
				const tagged = new Set(wire.filter((e) => e.event === "start" && e.tag === tag).map((e) => e.pid))
				return requests(wire).find(
					(e) => tagged.has(e.pid) && e.message.method === "tools/list" && alive(e.pid),
				)?.pid
			},
			60_000,
		)
	const gone = (pid) => until(`process ${pid} to exit`, () => (running(), !alive(pid)), 30_000)
	const taskResult = (count) => until(`task result ${count}`, () => (running(), results() >= count), 120_000)
	const step = async (label, action) => {
		const value = await action()
		check(label, true)
		return value
	}

	const first = await step("initial connect", () => connected("v1"))

	send({ command: "start", requestId: "1", prompt: taskPrompt(nonce) })
	await step("first task completes", () => taskResult(1))
	checkToolAndResource(jsonLines(cli.stdout), nonce, check)

	writeConfig({ fixture: stdioEntry("v1", { disabled: true }) })
	await step("disabled: true: server process exits", () => gone(first))

	writeConfig({ fixture: stdioEntry("v2") })
	const second = await step("re-enabled with new args: new process connects", () => connected("v2"))

	writeConfig({ fixture: stdioEntry("v3") })
	await step("args changed: old process exits", () => gone(second))
	const third = await step("args changed: new process connects", () => connected("v3"))

	const again = `${nonce}-after-edit`
	send({
		command: "message",
		requestId: "2",
		prompt: `Call the "echo" tool of the "fixture" server again with text set to "${again}", then call attempt_completion quoting the result.`,
	})
	await step("follow-up task completes", () => taskResult(2))
	check(
		"nonce echoed after the edits",
		toolResults(jsonLines(cli.stdout)).some((r) => r.includes(`echo: ${again}`)),
	)
	check(
		"follow-up call served by the newest process",
		requests(readWire(wireFile)).some((e) => e.pid === third && e.message.params?.arguments?.text === again),
	)

	writeConfig({})
	await step("entry removed: server process exits", () => gone(third))
	check("watcher preload was active", cli.stderr.includes("[cli-fs-watch] watching"))

	send({ command: "shutdown", requestId: "3" })
	cli.child.stdin.end()
}

// Last, so that every declaration above is initialised.
if (flags.inner) {
	await runCell(flags.inner, outDir)
} else {
	await main()
}
