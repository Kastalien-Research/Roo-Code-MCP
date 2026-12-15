#!/usr/bin/env node
// Direct use of the real extension bundle through the Roo CLI, against the fixture MCP servers,
// with a real model (Step 2 of the verification plan; Step 1 when run before the migration).
//
//   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs <evidence-dir> [options]
//
//   --cells a,b        run only these cells (default: all; see --list)
//   --list             print the cell names and exit
//   --phase p          "baseline" (unmigrated client: no server/discover probe expected) or "after".
//                      Default: "baseline" if the evidence dir is named baseline, else "after".
//   --compare <dir>    baseline evidence for the legacy cells in phase "after"
//                      (default: the sibling directory "baseline")
//   --model <id>       OpenRouter model (default openai/gpt-4.1)
//   --skip-build       use the bundle and CLI already built
//
// Do not wrap this in heavy.sh: it queues the build and the cell matrix through heavy.sh itself
// (found at ../_shared/heavy.sh, or HEAVY_SH). The OpenRouter key is read only by dotenvx from
// apps/vscode-e2e/.env.local and only inside the CLI's own process.

import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import { createRequire } from "node:module"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const require = createRequire(import.meta.url)
const surface = require("./surface.cjs")
const wire = require("./wire-checks.cjs")
const { check, readJsonl } = wire

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, "../../../..")
const extensionDir = path.join(repoRoot, "src/dist")
const cliEntry = path.join(repoRoot, "apps/cli/dist/index.js")
const envFile = path.join(repoRoot, "apps/vscode-e2e/.env.local")
const dotenvx = path.join(repoRoot, "node_modules/.bin/dotenvx")
const preload = path.join(here, "cli-preload.cjs")
const SERVER = "fixture"
const CELL_TIMEOUT_MS = 240_000

process.env.RIPGREP_CONFIG_PATH ??= "/Users/b.c.nims/.claude/ripgreprc"

const CELLS = {
	"modern-stdio": { kind: "use", era: "modern", transport: "stdio", checks: wire.modernStdioChecks },
	"modern-http": { kind: "use", era: "modern", transport: "http", checks: wire.modernHttpChecks },
	"legacy-stdio": { kind: "use", era: "legacy", transport: "stdio", checks: wire.legacyStdioChecks },
	"legacy-http": { kind: "use", era: "legacy", transport: "http", checks: wire.legacyHttpChecks },
	"legacy-sse": { kind: "use", era: "legacy", transport: "sse", checks: wire.legacySseChecks },
	"timeout-stdio": { kind: "timeout", era: "modern", transport: "stdio" },
	"timeout-http": { kind: "timeout", era: "modern", transport: "http" },
	"config-legacy": { kind: "config", era: "legacy", transport: "stdio" },
	"config-modern": { kind: "config", era: "modern", transport: "stdio" },
}

// ---------------------------------------------------------------------------
// Options, build, and queueing through heavy.sh
// ---------------------------------------------------------------------------

function parseOptions(argv) {
	const options = { cells: Object.keys(CELLS), model: "openai/gpt-4.1" }

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]

		if (arg === "--list") options.list = true
		else if (arg === "--skip-build") options.skipBuild = true
		else if (arg === "--matrix-only") options.matrixOnly = true
		else if (arg === "--cells") options.cells = argv[++i].split(",")
		else if (arg === "--phase") options.phase = argv[++i]
		else if (arg === "--compare") options.compare = path.resolve(argv[++i])
		else if (arg === "--model") options.model = argv[++i]
		else if (!arg.startsWith("--") && !options.evidence) options.evidence = path.resolve(arg)
		else throw new Error(`unknown argument: ${arg}`)
	}

	const unknown = options.cells.filter((cell) => !CELLS[cell])

	if (unknown.length) {
		throw new Error(`unknown cells: ${unknown.join(", ")} (see --list)`)
	}

	if (!options.list && !options.evidence) {
		throw new Error("usage: run-direct-use.mjs <evidence-dir> [--cells a,b] [--phase baseline|after]")
	}

	if (options.evidence) {
		options.phase ??= path.basename(options.evidence) === "baseline" ? "baseline" : "after"
		options.compare ??= path.join(path.dirname(options.evidence), "baseline")

		if (!["baseline", "after"].includes(options.phase)) {
			throw new Error(`--phase must be baseline or after, not ${options.phase}`)
		}
	}

	return options
}

/** True when an ancestor process already holds a heavy.sh slot, so queueing again could deadlock. */
function holdsHeavySlot() {
	let pid = process.ppid

	for (let depth = 0; depth < 12 && pid > 1; depth++) {
		const line = execFileSync("ps", ["-o", "ppid=,command=", "-p", String(pid)], { encoding: "utf8" }).trim()

		if (/locks\/slot\d+\.lock/.test(line)) {
			return true
		}

		pid = Number(line.split(/\s+/)[0])
	}

	return false
}

function runHeavy(command) {
	const heavy = process.env.HEAVY_SH ?? path.resolve(repoRoot, "../_shared/heavy.sh")
	const argv = fs.existsSync(heavy) && !holdsHeavySlot() ? [heavy, ...command] : command
	console.log(`$ ${argv.join(" ")}`)
	const { status } = spawnSync(argv[0], argv.slice(1), { cwd: repoRoot, stdio: "inherit" })
	return status ?? 1
}

function build() {
	const flags = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]

	for (const task of [["bundle"], ["build", "--filter=@roo-code/cli"]]) {
		const status = runHeavy(["pnpm", "exec", "turbo", ...task, ...flags])

		if (status !== 0) {
			console.error(`build failed: turbo ${task.join(" ")} exited ${status}`)
			process.exit(status)
		}
	}
}

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 30_000) {
	for (const deadline = Date.now() + timeoutMs; Date.now() < deadline; await sleep(100)) {
		const value = predicate()

		if (value) {
			return value
		}
	}

	return undefined
}

const isAlive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

const fixturePath = (era) => path.join(here, `${era}-server.mjs`)

/** Starts an HTTP or SSE fixture and resolves with its OS-assigned port. */
function startHttpFixture(cell, files, token) {
	const child = spawn(
		process.execPath,
		[fixturePath(cell.era), "--transport", cell.transport, "--log", files.wire, "--token", token],
		{ stdio: ["ignore", "pipe", fs.openSync(files.fixtureStderr, "a")] },
	)

	return new Promise((resolve, reject) => {
		let output = ""
		const timer = setTimeout(() => reject(new Error("fixture did not report a port within 15 s")), 15_000)
		child.once("exit", (code) => reject(new Error(`fixture exited ${code} before reporting a port`)))
		child.stdout.on("data", (data) => {
			output += data

			if (output.includes("\n")) {
				clearTimeout(timer)
				resolve({ child, port: JSON.parse(output.split("\n")[0]).port })
			}
		})
	})
}

function startCli({ workspace, home, files, args, watch, model }) {
	const transcript = fs.openSync(files.transcript, "a")
	const stderr = fs.openSync(files.stderr, "a")
	const child = spawn(
		dotenvx,
		[
			...["run", "-f", envFile, "--", process.execPath, "-r", preload, cliEntry],
			...["--print", "--output-format", "stream-json", "--ephemeral", "--exit-on-error"],
			...["--provider", "openrouter", "--model", model, "--mode", "code", "--reasoning-effort", "disabled"],
			...["--consecutive-mistake-limit", "3", "--extension", extensionDir, "--workspace", workspace],
			...args,
		],
		{
			cwd: workspace,
			// A private HOME keeps the developer's ~/.roo settings, rules and modes out of the run.
			env: { ...process.env, HOME: home, MCP_HUB_STATE_LOG: files.hub, MCP_SHIM_WATCH: watch ? "1" : "0" },
			stdio: ["pipe", transcript, stderr],
			detached: true,
		},
	)

	const exited = new Promise((resolve) => {
		child.once("error", (error) => resolve(`spawn error: ${error.message}`))
		child.once("exit", (code, signal) => resolve(code ?? signal))
	})

	/** The exit code, or "timeout" after killing the CLI's own process group. */
	const wait = async (timeoutMs) => {
		let timer
		const expired = new Promise((resolve) => (timer = setTimeout(() => resolve("timeout"), timeoutMs)))
		const result = await Promise.race([exited, expired])
		clearTimeout(timer)

		if (result === "timeout") {
			try {
				process.kill(-child.pid, "SIGKILL")
			} catch {
				// Already gone.
			}
		}

		return result
	}

	return { child, wait }
}

// ---------------------------------------------------------------------------
// Evidence helpers
// ---------------------------------------------------------------------------

/** The client's latest view of the fixture server: undefined if never reported, null if absent. */
function serverView(hubFile) {
	const latest = readJsonl(hubFile).at(-1)
	return latest ? (latest.servers.find((server) => server.name === SERVER) ?? null) : undefined
}

function normalizedView(server) {
	const byName = (a, b) => String(a.name).localeCompare(String(b.name))

	return (
		server && {
			status: server.status,
			instructions: server.instructions,
			tools: (server.tools ?? [])
				.map(({ name, description, inputSchema, alwaysAllow, enabledForPrompt }) => ({
					name,
					description,
					inputSchema,
					alwaysAllow,
					enabledForPrompt,
				}))
				.sort(byName),
			resources: (server.resources ?? [])
				.map(({ uri, name, mimeType }) => ({ uri, name, mimeType }))
				.sort(byName),
			resourceTemplates: (server.resourceTemplates ?? [])
				.map(({ uriTemplate, name, mimeType }) => ({ uriTemplate, name, mimeType }))
				.sort(byName),
		}
	)
}

function hubChecks(server) {
	const detail = server ? `status ${server.status}; error ${server.error || "none"}` : "server never reported"

	return [
		check("client: server connected", server?.status === "connected", detail),
		check("client: instructions shown", server?.instructions === surface.INSTRUCTIONS, server?.instructions),
		check(
			"client: tools echo and slow listed",
			["echo", "slow"].every((name) => server?.tools?.some((tool) => tool.name === name)),
		),
		check(
			"client: resource listed",
			server?.resources?.some((resource) => resource.uri === surface.RESOURCE_URI),
		),
		check(
			"client: resource template listed",
			server?.resourceTemplates?.some((template) => template.uriTemplate === surface.RESOURCE_TEMPLATE),
		),
	]
}

const mcpResults = (transcript) =>
	transcript
		.filter((event) => event.type === "tool_result" && event.subtype === "mcp")
		.map((event) => event.tool_result?.output ?? "")

/** Removes anything shaped like an OpenRouter key from the evidence. Returns the files that had one. */
function redact(directory) {
	const leaked = []

	for (const name of fs.readdirSync(directory)) {
		const file = path.join(directory, name)
		const text = fs.readFileSync(file, "utf8")
		const clean = text.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, "[REDACTED]")

		if (clean !== text) {
			fs.writeFileSync(file, clean)
			leaked.push(name)
		}
	}

	return leaked
}

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function serverConfig(cell, files, token, port, extra = {}) {
	const always = { alwaysAllow: ["echo", "slow"], ...extra }

	if (cell.transport === "stdio") {
		const args = [fixturePath(cell.era), "--transport", "stdio", "--log", files.wire, "--token", token]
		return { command: process.execPath, args, ...always }
	}

	const [type, route] = cell.transport === "http" ? ["streamable-http", "mcp"] : ["sse", "sse"]
	return { type, url: `http://127.0.0.1:${port}/${route}`, ...always }
}

const writeConfig = (workspace, servers) =>
	fs.writeFileSync(path.join(workspace, ".roo/mcp.json"), JSON.stringify({ mcpServers: servers }, null, 2))

async function runPromptCell(run) {
	const { name, cell, files, options, token, nonce } = run
	const prompt =
		cell.kind === "timeout"
			? `Call the MCP tool "slow" on the MCP server "${SERVER}" exactly once. If it fails or times out, do not call it again. Then use attempt_completion to report what happened.`
			: `Use MCP for two steps, then finish. 1) Call the tool "echo" on the MCP server "${SERVER}" with the arguments {"message": "${nonce}"}. 2) Read the resource "${surface.RESOURCE_URI}" from the MCP server "${SERVER}". Then use attempt_completion to report both results verbatim.`

	const cli = startCli({ ...run, model: options.model, args: ["--oneshot", prompt] })
	cli.child.stdin.end()
	const exit = await cli.wait(CELL_TIMEOUT_MS)

	const transcript = readJsonl(files.transcript)
	const results = mcpResults(transcript)
	const events = readJsonl(files.wire)
	const server = serverView(files.hub)
	const checks = [check("CLI exited 0", exit === 0, `exit ${exit}`)]

	if (cell.kind === "timeout") {
		const errors = [...transcript.filter((e) => e.type === "error").map((e) => e.content ?? ""), ...results]

		checks.push(
			...hubChecks(server),
			check(
				"transcript: tool error reporting a timeout",
				errors.some((text) => /time(d)? ?out/i.test(text)),
				errors.join(" | ").slice(0, 300),
			),
			check(
				"transcript: no successful slow result",
				transcript.length > 0 && !results.some((text) => text.includes("slow done")),
			),
			...wire.timeoutChecks(events, cell),
		)
	} else {
		const echo = surface.echoText(nonce)
		const resource = surface.resourceText(token)

		checks.push(
			...hubChecks(server),
			check(
				"transcript: echo tool result carries the nonce",
				results.some((text) => text.includes(echo)),
				results.join(" | ").slice(0, 300),
			),
			check(
				"transcript: resource read result carries the resource text",
				results.some((text) => text.includes(resource)),
			),
			check(
				"transcript: task completed successfully",
				transcript.some((event) => event.type === "result" && event.success === true),
			),
			...cell.checks(events, { phase: options.phase, nonce, uri: surface.RESOURCE_URI }),
		)

		const view = {
			server: normalizedView(server),
			results: [
				...new Set(results.map((t) => t.replaceAll(nonce, "<nonce>").replaceAll(token, "<token>"))),
			].sort(),
		}
		fs.writeFileSync(path.join(files.directory, "view.json"), JSON.stringify(view, null, 2))

		if (cell.era === "legacy" && options.phase === "after") {
			const baseline = path.join(options.compare, name, "view.json")
			const expected = fs.existsSync(baseline) ? fs.readFileSync(baseline, "utf8") : undefined

			checks.push(
				check(
					"identical to baseline (client view and MCP results)",
					expected !== undefined && JSON.stringify(JSON.parse(expected)) === JSON.stringify(view),
					expected === undefined ? `no baseline at ${baseline}` : "see view.json in both directories",
				),
			)
		}
	}

	return checks
}

/** One open CLI session, no model: edit .roo/mcp.json and watch the server processes. */
async function runConfigCell(run) {
	const { cell, files, workspace, options, token } = run
	const cli = startCli({ ...run, model: options.model, watch: true, args: ["--stdin-prompt-stream"] })
	// The stream mode needs at least one command; ping starts no task.
	cli.child.stdin.write(JSON.stringify({ command: "ping", requestId: "ping-1" }) + "\n")

	const checks = []
	const config = (extra) => ({ [SERVER]: serverConfig(cell, files, token, undefined, extra) })
	const sessionPids = () => [
		...new Set(
			wire
				.inbound(readJsonl(files.wire))
				.filter((m) => m.method === "tools/list")
				.map((m) => m.pid),
		),
	]
	const connectedAs = (previous) =>
		waitFor(() => {
			const pid = sessionPids().find((candidate) => !previous.includes(candidate) && isAlive(candidate))
			return pid && serverView(files.hub)?.status === "connected" ? pid : undefined
		})
	const step = async (name, action) => {
		const { ok, detail } = await action()
		checks.push(check(name, ok, detail))

		if (!ok) {
			throw new Error(`stopped at "${name}"`)
		}
	}
	const seen = []

	try {
		let pid

		await step("initial: server process running and connected", async () => {
			pid = await connectedAs(seen)
			seen.push(pid)
			return { ok: pid, detail: `pid ${pid}` }
		})

		await step("disabled: true: process exits and the client shows it disabled", async () => {
			writeConfig(workspace, config({ disabled: true }))
			const ok = await waitFor(() => {
				const server = serverView(files.hub)
				return !isAlive(pid) && server?.disabled === true && server.status === "disconnected"
			})
			return { ok, detail: `pid ${pid} alive=${isAlive(pid)}` }
		})

		await step("disabled: false: a new process connects", async () => {
			writeConfig(workspace, config())
			pid = await connectedAs(seen)
			seen.push(pid)
			return { ok: pid, detail: `pid ${pid}` }
		})

		await step("changed args: old process exits, new process has the new args", async () => {
			const previous = pid
			const changed = config()
			changed[SERVER].args.push("--tag", "changed")
			writeConfig(workspace, changed)
			pid = await connectedAs(seen)
			seen.push(pid)
			const argv = readJsonl(files.wire).find((e) => e.event === "start" && e.pid === pid)?.argv ?? []
			const gone = await waitFor(() => !isAlive(previous), 10_000)
			return { ok: pid && gone && argv.includes("changed"), detail: `pid ${previous} -> ${pid}` }
		})

		await step("entry removed: process exits and the server disappears", async () => {
			writeConfig(workspace, {})
			const ok = await waitFor(() => !isAlive(pid) && serverView(files.hub) === null)
			return { ok, detail: `pid ${pid} alive=${isAlive(pid)}` }
		})
	} catch (error) {
		checks.push(check("all config-edit steps reached", false, error.message))
	}

	cli.child.stdin.write(JSON.stringify({ command: "shutdown", requestId: "shutdown-1" }) + "\n")
	cli.child.stdin.end()
	const exit = await cli.wait(30_000)
	checks.push(check("CLI exited 0", exit === 0, `exit ${exit}`))

	const messages = wire.inbound(readJsonl(files.wire))

	if (cell.era === "modern") {
		const sessions = sessionPids()
		checks.push(
			...wire.envelopeChecks(messages.filter((m) => sessions.includes(m.pid) && m.id !== undefined)),
			check("wire: no initialize", sessions.length > 0 && !messages.some((m) => m.method === "initialize")),
		)
	} else {
		checks.push(
			check(
				"wire: every session process was opened with initialize",
				sessionPids().length > 0 &&
					sessionPids().every((pid) => messages.some((m) => m.pid === pid && m.method === "initialize")),
			),
		)
	}

	return checks
}

async function runCell(name, options) {
	const cell = CELLS[name]
	const directory = path.join(options.evidence, name)

	// Keep earlier evidence, out of the way: wire logs are appended to.
	if (fs.existsSync(directory)) {
		fs.renameSync(directory, `${directory}.previous-${Date.now()}`)
	}

	fs.mkdirSync(directory, { recursive: true })

	const files = {
		directory,
		wire: path.join(directory, "wire.jsonl"),
		hub: path.join(directory, "hub-state.jsonl"),
		transcript: path.join(directory, "transcript.jsonl"),
		stderr: path.join(directory, "cli-stderr.log"),
		fixtureStderr: path.join(directory, "fixture-stderr.log"),
	}
	const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "roo-mcp-"))
	const workspace = path.join(scratch, "workspace")
	const home = path.join(scratch, "home")
	const token = `token-${randomBytes(4).toString("hex")}`
	const nonce = `nonce-${randomBytes(6).toString("hex")}`
	fs.mkdirSync(path.join(workspace, ".roo"), { recursive: true })
	fs.mkdirSync(home)

	let fixture
	let checks

	try {
		if (cell.transport !== "stdio") {
			fixture = await startHttpFixture(cell, files, token)
		}

		const extra = cell.kind === "timeout" ? { timeout: 2 } : {}
		writeConfig(workspace, { [SERVER]: serverConfig(cell, files, token, fixture?.port, extra) })
		fs.copyFileSync(path.join(workspace, ".roo/mcp.json"), path.join(directory, "mcp.json"))

		const run = { name, cell, files, options, workspace, home, token, nonce }
		checks = await (cell.kind === "config" ? runConfigCell(run) : runPromptCell(run))
	} catch (error) {
		checks = [check("cell ran to completion", false, error.stack ?? error)]
	} finally {
		fixture?.child.kill("SIGTERM")
		fs.rmSync(scratch, { recursive: true, force: true })
	}

	const leaked = redact(directory)

	if (leaked.length) {
		checks.push(check("no API key in evidence", false, `redacted in ${leaked.join(", ")}`))
	}

	const result = { cell: name, pass: checks.length > 0 && checks.every((c) => c.ok), nonce, token, checks }
	fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(result, null, 2))
	return result
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const options = parseOptions(process.argv.slice(2))

if (options.list) {
	console.log(Object.keys(CELLS).join("\n"))
	process.exit(0)
}

if (!options.matrixOnly) {
	if (!options.skipBuild) {
		build()
	}

	const self = fileURLToPath(import.meta.url)
	process.exit(runHeavy(["node", self, ...process.argv.slice(2), "--matrix-only"]))
}

for (const required of [path.join(extensionDir, "extension.js"), cliEntry, envFile, dotenvx]) {
	if (!fs.existsSync(required)) {
		console.error(`missing: ${required}`)
		process.exit(1)
	}
}

fs.mkdirSync(options.evidence, { recursive: true })
const git = (...args) => execFileSync("git", args, { cwd: repoRoot, encoding: "utf8" }).trim()
const provenance = {
	startedAt: new Date().toISOString(),
	phase: options.phase,
	model: options.model,
	node: process.version,
	head: git("rev-parse", "HEAD"),
	uncommitted: git("status", "--porcelain"),
	bundleSha256: createHash("sha256")
		.update(fs.readFileSync(path.join(extensionDir, "extension.js")))
		.digest("hex"),
}

const results = []

for (const name of options.cells) {
	console.log(`\n=== ${name} (${options.phase}) ===`)
	const result = await runCell(name, options)
	results.push(result)

	for (const { name: checkName, ok, detail } of result.checks) {
		console.log(`  ${ok ? "ok  " : "FAIL"} ${checkName}${!ok && detail ? ` [${detail}]` : ""}`)
	}
}

const summary = [
	`phase ${provenance.phase}, head ${provenance.head}, model ${provenance.model}`,
	`bundle sha256 ${provenance.bundleSha256}`,
	...results.map(
		(r) =>
			`${r.pass ? "PASS" : "FAIL"}  ${r.cell}  (${r.checks.filter((c) => c.ok).length}/${r.checks.length} checks)`,
	),
].join("\n")

const stamp = provenance.startedAt.replace(/[:.]/g, "-")
fs.writeFileSync(path.join(options.evidence, `summary-${stamp}.json`), JSON.stringify({ provenance, results }, null, 2))
fs.writeFileSync(path.join(options.evidence, `summary-${stamp}.txt`), summary + "\n")
console.log(`\n${summary}\nevidence: ${options.evidence}`)

// Non-zero when any cell failed. On the baseline the modern cells are expected to fail.
process.exit(results.every((result) => result.pass) ? 0 : 1)
