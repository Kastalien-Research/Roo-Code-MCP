// Direct-use matrix: the real extension bundle, hosted by apps/cli, against the fixture
// MCP servers, driven by a real model. It builds, so run it through the heavy-step queue,
// from the repository root:
//
//   $SHARED/heavy.sh node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs <outdir> \
//       [--expect baseline|after] [--cells id,id] [--model id] [--skip-build]
//
// How apps/cli is pointed at the locally built extension:
//   - `turbo bundle` writes the extension to src/dist/extension.js;
//   - `turbo build --filter=@roo-code/cli` writes the CLI to apps/cli/dist/index.js;
//   - the CLI `require()`s <--extension>/extension.js with its `vscode` shim, so every run
//     passes `--extension src/dist` explicitly (its default resolves to the same place, but
//     ROO_EXTENSION_PATH would override the default).
// Each run uses `--ephemeral` and a fresh temp workspace holding only `.roo/mcp.json`. The
// OpenRouter key is loaded by dotenvx from apps/vscode-e2e/.env.local and is never read here.
//
// Config-edit cells keep one CLI session open with `--stdin-prompt-stream` (instead of
// `--oneshot`) and preload cli-file-watcher.mjs, because the CLI's vscode shim has no file
// watching of its own.
//
// --expect after     (default) the plan's wire-log expectations for the migrated client.
// --expect baseline  unmodified client: legacy cells pass with an `initialize` handshake and
//                    no probe; modern cells must fail to connect (reported as XFAIL).
//
// Writes <outdir>/<cell>/{mcp.json,transcript.jsonl,stderr.log,wire.jsonl,result.json} and
// <outdir>/results.json. Exits 0 only if every selected cell is PASS or XFAIL.

import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE_TEXT, RESOURCE_URI } from "./shared.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../../..")
const CLI = path.join(ROOT, "apps/cli/dist/index.js")
const EXTENSION = path.join(ROOT, "src/dist")
const SERVER = "fixture"
const META = "io.modelcontextprotocol/"
const CELL_TIMEOUT_MS = 240_000

const CELLS = [
	{ id: "modern-stdio", server: "modern", transport: "stdio" },
	{ id: "modern-http", server: "modern", transport: "http" },
	{ id: "legacy-stdio", server: "legacy", transport: "stdio" },
	{ id: "legacy-http", server: "legacy", transport: "http" },
	{ id: "legacy-sse", server: "legacy", transport: "sse" },
	{ id: "timeout-modern-http", server: "modern", transport: "http", kind: "timeout" },
	{ id: "timeout-modern-stdio", server: "modern", transport: "stdio", kind: "timeout" },
	{ id: "config-edits-legacy-stdio", server: "legacy", transport: "stdio", kind: "config" },
	{ id: "config-edits-modern-stdio", server: "modern", transport: "stdio", kind: "config" },
]

const { values: options, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		expect: { type: "string", default: "after" },
		cells: { type: "string" },
		model: { type: "string", default: "anthropic/claude-sonnet-4.5" },
		"skip-build": { type: "boolean", default: false },
	},
})

if (positionals.length !== 1 || !["baseline", "after"].includes(options.expect)) {
	console.error("usage: run-direct-use.mjs <outdir> [--expect baseline|after] [--cells ids] [--model id]")
	process.exit(64)
}

const OUT = path.resolve(positionals[0])
const BASELINE = options.expect === "baseline"
const wanted = options.cells?.split(",")
const unknown = wanted?.filter((id) => !CELLS.some((cell) => cell.id === id)) ?? []

if (unknown.length) {
	console.error(`unknown cells: ${unknown.join(", ")}; known: ${CELLS.map((cell) => cell.id).join(", ")}`)
	process.exit(64)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const redact = (text) => text.replace(/sk-or-[A-Za-z0-9_-]+/g, "[REDACTED]")

const env = {
	...process.env,
	RIPGREP_CONFIG_PATH: process.env.RIPGREP_CONFIG_PATH ?? path.join(os.homedir(), ".claude/ripgreprc"),
	USE_BUILTIN_RIPGREP: "0",
}
delete env.ROO_EXTENSION_PATH
delete env.MCP_WIRE_LOG
delete env.MCP_SLOW_MS

function build() {
	const flags = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]

	for (const task of [["bundle"], ["build", "--filter=@roo-code/cli"]]) {
		const result = spawnSync("pnpm", ["exec", "turbo", ...task, ...flags], { cwd: ROOT, env, stdio: "inherit" })

		if (result.status !== 0) {
			console.error(`build failed: turbo ${task.join(" ")} (exit ${result.status})`)
			process.exit(1)
		}
	}
}

/** Entries of a wire log written by the fixture servers. */
function readWire(file) {
	if (!existsSync(file)) {
		return []
	}

	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

const messages = (wire) => wire.filter((entry) => entry.event === "message")
const received = (wire, method, pid) =>
	messages(wire).filter((entry) => entry.message.method === method && (pid === undefined || entry.pid === pid))

async function until(description, condition, timeout = 30_000) {
	const deadline = Date.now() + timeout

	while (Date.now() < deadline) {
		const value = condition()

		if (value) {
			return value
		}

		await sleep(100)
	}

	throw new Error(`timed out waiting for ${description}`)
}

const isAlive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** Start an HTTP/SSE fixture server and wait for the port it got. */
function startServer(args) {
	const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "inherit"] })

	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error("fixture server did not report a port")), 15_000)

		child.stdout.on("data", (data) => {
			const match = /LISTENING (\S+)/.exec(data)

			if (match) {
				clearTimeout(timer)
				resolve({ child, url: match[1] })
			}
		})
		child.on("exit", (code) => reject(new Error(`fixture server exited with ${code}`)))
	})
}

// CLI sessions have their own process groups, so an interrupted run has to stop them itself.
const running = new Set()

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
	process.on(signal, () => {
		running.forEach((stop) => stop())
		process.exit(1)
	})
}

/** Run the CLI in its own process group; every stdout line is timestamped. */
function startCli(cell, args, { watcher = false } = {}) {
	const preload = watcher ? ["--import", pathToFileURL(path.join(HERE, "cli-file-watcher.mjs")).href] : []
	const child = spawn(
		"npx",
		[
			...["dotenvx", "run", "-f", "apps/vscode-e2e/.env.local", "--"],
			...["node", ...preload, CLI, "--print", "--output-format", "stream-json", "--ephemeral"],
			...["--workspace", cell.workspace, "--extension", EXTENSION],
			...["--provider", "openrouter", "--model", options.model],
			...["--mode", "code", "--reasoning-effort", "disabled", "--exit-on-error"],
			...args,
		],
		{ cwd: ROOT, env, detached: true, stdio: ["pipe", "pipe", "pipe"] },
	)

	const events = []
	let buffer = ""
	let stderr = ""

	child.stdout.on("data", (data) => {
		buffer += data
		const lines = buffer.split("\n")
		buffer = lines.pop()

		for (const line of lines.filter((value) => value.trim())) {
			let event

			try {
				event = JSON.parse(line)
			} catch {
				event = { type: "raw", content: line }
			}

			events.push({ receivedAt: Date.now(), ...event })

			// Nobody can answer this ask, so the session would only sit until the timeout.
			if (event.subtype === "mistake_limit_reached") {
				kill()
			}
		}
	})
	child.stderr.on("data", (data) => (stderr += data))
	child.stdin.on("error", () => {})

	let exitCode
	const exited = new Promise((resolve) => child.on("close", (code) => resolve((exitCode = code ?? "signal"))))
	function kill() {
		if (exitCode === undefined) {
			try {
				process.kill(-child.pid, "SIGKILL")
			} catch {
				// Already gone.
			}
		}
	}
	running.add(kill)
	const timer = setTimeout(kill, CELL_TIMEOUT_MS * (watcher ? 3 : 1))

	return {
		events,
		send: (command) => child.stdin.write(JSON.stringify({ requestId: randomUUID(), ...command }) + "\n"),
		closeStdin: () => child.stdin.end(),
		get exitCode() {
			return exitCode
		},
		async finish(graceMs = CELL_TIMEOUT_MS * 3) {
			const grace = setTimeout(kill, graceMs)
			await exited
			clearTimeout(grace)
			clearTimeout(timer)
			running.delete(kill)
			writeFileSync(
				path.join(cell.out, "transcript.jsonl"),
				redact(events.map((event) => JSON.stringify(event) + "\n").join("")),
			)
			writeFileSync(path.join(cell.out, "stderr.log"), redact(stderr))
			return exitCode
		},
	}
}

const mcpOutputs = (events) =>
	events
		.filter((event) => event.type === "tool_result" && event.subtype === "mcp")
		.map((event) => event.tool_result?.output ?? "")

const sawOutput = (events, text) => mcpOutputs(events).some((output) => output.includes(text))

// The prompts name the functions the extension offers the model, to keep the run about MCP.
const echoPrompt = (nonce, { resource = true } = {}) =>
	[
		`Call the tool mcp--${SERVER}--echo exactly once with the text "${nonce}".`,
		resource
			? `Then call access_mcp_resource exactly once with server_name "${SERVER}" and uri "${RESOURCE_URI}".`
			: "",
		"Then call attempt_completion and report what came back. If the tool is not available, call attempt_completion at once and say so.",
		"Do not use any other tool.",
	].join(" ")

const slowPrompt =
	`Call the tool mcp--${SERVER}--slow exactly once. Do not retry it, whatever happens. ` +
	"Then call attempt_completion and state what happened. If the tool is not available, call attempt_completion at once and say so. " +
	"Do not use any other tool."

/** Unmodified client against a modern-only server: it tried `initialize` and got nowhere. */
function expectConnectFailure(check, cell) {
	const wire = readWire(cell.wireLog)
	check("client attempted `initialize`", received(wire, "initialize").length > 0)
	check("server list never fetched", received(wire, "tools/list").length === 0)
	check("no tool call reached the server", received(wire, "tools/call").length === 0)
}

function checkEnvelope(check, wire, pid) {
	const requests = messages(wire).filter(
		(entry) => entry.pid === pid && entry.message.id !== undefined && entry.message.method,
	)
	const bad = requests.filter(({ message }) => {
		const meta = message.params?._meta ?? {}
		return !(
			meta[`${META}protocolVersion`] === "2026-07-28" &&
			meta[`${META}clientCapabilities`] !== undefined &&
			meta[`${META}clientInfo`]?.name === "Roo Code"
		)
	})

	check(
		"every request carries the 2026-07-28 _meta envelope with clientInfo.name Roo Code",
		requests.length > 0 && bad.length === 0,
		bad.map(({ message }) => message.method).join(", "),
	)
}

function checkModernWire(check, cell, wire) {
	const call = received(wire, "tools/call")[0]
	check("no `initialize`", received(wire, "initialize").length === 0)

	if (!call) {
		check("server received tools/call", false)
		return
	}

	checkEnvelope(check, wire, call.pid)

	if (cell.transport === "stdio") {
		check(
			"a sibling process received server/discover",
			received(wire, "server/discover").some((entry) => entry.pid !== call.pid),
		)
		return
	}

	const requests = wire.filter((entry) => entry.event === "http_request")
	const posts = messages(wire).filter((entry) => entry.message.id !== undefined)
	const names = { "tools/call": "name", "resources/read": "uri" }

	check("server/discover received", received(wire, "server/discover").length > 0)
	check(
		"POST only (no GET or DELETE)",
		requests.every((entry) => entry.method === "POST"),
	)
	check(
		"no Mcp-Session-Id",
		requests.every((entry) => entry.headers["mcp-session-id"] === undefined),
	)
	check(
		"MCP-Protocol-Version: 2026-07-28 and Mcp-Method on every request",
		posts.every(
			({ headers, message }) =>
				headers["mcp-protocol-version"] === "2026-07-28" && headers["mcp-method"] === message.method,
		),
	)
	check(
		"Mcp-Name on tools/call and resources/read",
		posts
			.filter(({ message }) => names[message.method])
			.every(({ headers, message }) => headers["mcp-name"] === message.params[names[message.method]]),
	)
}

function checkLegacyWire(check, cell, wire) {
	const call = received(wire, "tools/call")[0]
	const probes = received(wire, "server/discover")

	if (!call) {
		check("server received tools/call", false)
		return
	}

	const order = messages(wire)
		.filter((entry) => entry.pid === call.pid)
		.map((entry) => entry.message.method)
	const initialize = order.indexOf("initialize")

	check(
		"`initialize` then `notifications/initialized`",
		initialize !== -1 && order.indexOf("notifications/initialized") > initialize,
	)

	if (BASELINE || cell.transport === "sse") {
		check("no server/discover probe", probes.length === 0)
	} else {
		const first = messages(wire)[0]
		check("probed with server/discover before `initialize`", first?.message.method === "server/discover")
	}
}

async function runPromptCell(cell, check) {
	const nonce = `nonce-${randomUUID().slice(0, 12)}`
	const prompt = cell.kind === "timeout" ? slowPrompt : echoPrompt(nonce)

	const cli = startCli(cell, ["--oneshot", prompt])
	cli.closeStdin()
	const code = await cli.finish(CELL_TIMEOUT_MS)
	const wire = readWire(cell.wireLog)

	check("CLI exited 0", code === 0, `exit ${code}`)

	if (BASELINE && cell.server === "modern") {
		expectConnectFailure(check, cell)
		check("no MCP tool result in the transcript", !sawOutput(cli.events, "echo: "))
		return
	}

	if (cell.kind !== "timeout") {
		check("tool result contains the nonce", sawOutput(cli.events, `echo: ${nonce}`))
		check("resource text in the transcript", sawOutput(cli.events, RESOURCE_TEXT))
		;(cell.server === "modern" ? checkModernWire : checkLegacyWire)(check, cell, wire)
		return
	}

	const call = received(wire, "tools/call")[0]
	const error = cli.events.find((event) => event.type === "error" && /tim(ed )?out/i.test(event.content ?? ""))
	const elapsed = call && error ? error.receivedAt - call.ts : undefined

	check("tool error reports a timeout", Boolean(error))
	check("error arrived about 2s after the call", elapsed > 1_500 && elapsed < 8_000, `${elapsed}ms`)
	check("no slow tool result", !sawOutput(cli.events, "slow done"))

	if (cell.transport === "http") {
		check(
			"client closed the request stream",
			wire.some(
				(entry) =>
					entry.event === "http_client_closed" &&
					entry.requests.some((request) => request.method === "tools/call"),
			),
		)
		check("no notifications/cancelled POST", received(wire, "notifications/cancelled").length === 0)
	} else {
		check(
			"notifications/cancelled for the call",
			received(wire, "notifications/cancelled").some(
				(entry) => entry.message.params?.requestId === call?.message.id,
			),
		)
	}
}

/** One CLI session; the config file is edited underneath it. */
async function runConfigCell(cell, check) {
	const nonces = [1, 2, 3].map(() => `nonce-${randomUUID().slice(0, 12)}`)
	const cli = startCli(cell, ["--stdin-prompt-stream"], { watcher: true })

	// A connection is complete once the server got the last of the three list requests.
	const connectedPids = () => received(readWire(cell.wireLog), "resources/templates/list").map((entry) => entry.pid)
	const seen = new Set()
	const nextConnection = async (label) => {
		const pid = await until(label, () => connectedPids().find((value) => !seen.has(value)))
		seen.add(pid)
		return pid
	}
	const exits = (pid, label) => until(label, () => !isAlive(pid))
	const results = () => cli.events.filter((event) => event.type === "result").length
	const ask = async (command, nonce) => {
		const before = results()
		cli.send({ command, prompt: echoPrompt(nonce, { resource: false }) })
		await until("the task to complete", () => results() > before || cli.exitCode !== undefined, 120_000)
		check(`CLI session still open after asking ${command}`, cli.exitCode === undefined)
	}
	const step = (description) => check(description, true)

	try {
		if (BASELINE && cell.server === "modern") {
			await until("`initialize`", () => received(readWire(cell.wireLog), "initialize").length > 0)
			await sleep(3_000)
			expectConnectFailure(check, cell)
			return
		}

		const first = await nextConnection("the first connection")
		await ask("start", nonces[0])
		check("echo works on the first connection", sawOutput(cli.events, `echo: ${nonces[0]}`))

		cell.writeConfig({ args: [...cell.config.args, "--generation", "2"] })
		await exits(first, "the first process to exit after changing args")
		const second = await nextConnection("a reconnect after changing args")
		const argv = readWire(cell.wireLog).find(
			(entry) => entry.pid === second && entry.event === "process_start",
		).argv
		check("changed args: old process exited, new process has the new args", argv.includes("--generation"))

		cell.writeConfig({ disabled: true })
		await exits(second, "the process to exit after disabling")
		const starts = () => readWire(cell.wireLog).filter((entry) => entry.event === "process_start").length
		const startsWhenDisabled = starts()
		await sleep(3_000)
		check("disabled: process exited and none started", starts() === startsWhenDisabled)

		cell.writeConfig({ disabled: false })
		const third = await nextConnection("a reconnect after enabling")
		step("re-enabled: a new process connected")
		await ask("message", nonces[1])
		check("echo works after the reconnect", sawOutput(cli.events, `echo: ${nonces[1]}`))

		cell.writeConfig(null)
		await exits(third, "the process to exit after removing the entry")
		step("removed: process exited")
		const calls = received(readWire(cell.wireLog), "tools/call").length
		await ask("message", nonces[2])
		check("removed server cannot be called", !sawOutput(cli.events, `echo: ${nonces[2]}`))
		check("no further tools/call reached a server", received(readWire(cell.wireLog), "tools/call").length === calls)
	} finally {
		cli.send({ command: "shutdown" })
		cli.closeStdin()
		await cli.finish(30_000)
	}
}

async function runCell(definition) {
	const cell = { ...definition, out: path.join(OUT, definition.id) }
	rmSync(cell.out, { recursive: true, force: true })
	mkdirSync(cell.out, { recursive: true })
	cell.workspace = mkdtempSync(path.join(os.tmpdir(), "roo-mcp-cell-"))
	cell.wireLog = path.join(cell.out, "wire.jsonl")
	mkdirSync(path.join(cell.workspace, ".roo"))

	const checks = []
	const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), ...(!ok && detail ? { detail } : {}) })
	const args = [
		path.join(HERE, `${cell.server}-server.mjs`),
		...["--transport", cell.transport, "--wire-log", cell.wireLog],
	]
	let server
	const stopServer = () => server?.child.kill()
	running.add(stopServer)

	try {
		// The hub auto-approves a tool call only when the tool is listed in `alwaysAllow`.
		const common = { alwaysAllow: ["echo", "slow"], ...(cell.kind === "timeout" ? { timeout: 2 } : {}) }

		if (cell.transport === "stdio") {
			cell.config = { type: "stdio", command: process.execPath, args, ...common }
		} else {
			server = await startServer(args)
			const type = cell.transport === "sse" ? "sse" : "streamable-http"
			cell.config = { type, url: server.url, ...common }
		}

		cell.writeConfig = (changes) => {
			// `changes === null` removes the entry; otherwise they accumulate on it.
			cell.config = changes === null ? null : { ...cell.config, ...changes }
			const text = JSON.stringify({ mcpServers: cell.config ? { [SERVER]: cell.config } : {} }, null, 2)
			writeFileSync(path.join(cell.workspace, ".roo/mcp.json"), text)
			writeFileSync(path.join(cell.out, "mcp.json"), text)
		}
		cell.writeConfig({})

		await (cell.kind === "config" ? runConfigCell : runPromptCell)(cell, check)
	} catch (error) {
		check("cell ran to the end", false, redact(String(error?.message ?? error)))
	} finally {
		running.delete(stopServer)
		stopServer()
		rmSync(cell.workspace, { recursive: true, force: true })
	}

	const passed = checks.length > 0 && checks.every((item) => item.ok)
	const status = !passed ? "FAIL" : BASELINE && cell.server === "modern" ? "XFAIL" : "PASS"
	const result = { id: cell.id, expect: options.expect, status, checks }
	writeFileSync(path.join(cell.out, "result.json"), JSON.stringify(result, null, 2) + "\n")
	console.log(`${status.padEnd(5)} ${cell.id}`)

	for (const item of checks.filter((value) => !value.ok)) {
		console.log(`        failed: ${item.name}${item.detail ? ` (${item.detail})` : ""}`)
	}

	return result
}

mkdirSync(OUT, { recursive: true })

if (!options["skip-build"]) {
	build()
}

for (const file of [CLI, path.join(EXTENSION, "extension.js")]) {
	if (!existsSync(file)) {
		console.error(`missing build output: ${file}`)
		process.exit(1)
	}
}

const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" }).stdout.trim()
const run = {
	expect: options.expect,
	model: options.model,
	head: git("rev-parse", "HEAD"),
	dirty: git("status", "--porcelain") !== "",
	extensionSha256: createHash("sha256")
		.update(readFileSync(path.join(EXTENSION, "extension.js")))
		.digest("hex"),
}

const results = []

for (const cell of CELLS.filter((value) => !wanted || wanted.includes(value.id))) {
	results.push(await runCell(cell))
}

writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ ...run, results }, null, 2) + "\n")

console.log(`\nexpect=${run.expect} model=${run.model} head=${run.head.slice(0, 9)}${run.dirty ? " (dirty)" : ""}`)
console.log("| cell | result | checks passed |\n| --- | --- | --- |")

for (const { id, status, checks } of results) {
	console.log(`| ${id} | ${status} | ${checks.filter((item) => item.ok).length}/${checks.length} |`)
}

process.exit(results.every((result) => result.status !== "FAIL") ? 0 : 1)
