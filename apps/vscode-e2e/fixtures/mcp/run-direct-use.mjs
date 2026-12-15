// Direct-use verification: drives the real extension bundle through apps/cli
// against the fixture servers, with a real model. See README.md next to this file.
//
//   node run-direct-use.mjs <outDir> [--phase baseline|after] [--cell <name>]...
//                           [--skip-build] [--model <id>]
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

import { RESOURCE_URI, echoText } from "./surface.mjs"
import {
	check,
	expectedFailureChecks,
	mcpResults,
	timeoutChecks,
	transcriptChecks,
	wireChecks,
	withMethod,
} from "./wire-checks.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "../../../..")
const CLI = path.join(ROOT, "apps/cli/dist/index.js")
const BUNDLE_DIR = path.join(ROOT, "src/dist")
const RIPGREPRC = "/Users/b.c.nims/.claude/ripgreprc"
const SERVER = "fixture"
const RUN_TIMEOUT_MS = 5 * 60_000
// Stream-json output turns off the CLI's own approval prompts, and the extension only
// auto-approves an MCP tool that its server entry lists here.
const ALWAYS_ALLOW = ["echo", "slow"]

const CELLS = {
	"modern-stdio": { kind: "connect", server: "modern", transport: "stdio" },
	"modern-http": { kind: "connect", server: "modern", transport: "http" },
	"legacy-stdio": { kind: "connect", server: "legacy", transport: "stdio" },
	"legacy-http": { kind: "connect", server: "legacy", transport: "http" },
	"legacy-sse": { kind: "connect", server: "legacy", transport: "sse" },
	"timeout-modern-http": { kind: "timeout", server: "modern", transport: "http" },
	"timeout-modern-stdio": { kind: "timeout", server: "modern", transport: "stdio" },
	"config-edits-legacy": { kind: "config", server: "legacy", transport: "stdio" },
	"config-edits-modern": { kind: "config", server: "modern", transport: "stdio" },
}

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		phase: { type: "string", default: "after" },
		cell: { type: "string", multiple: true },
		"skip-build": { type: "boolean", default: false },
		model: { type: "string", default: "openai/gpt-4.1" },
	},
})

const outDir = positionals[0] && path.resolve(positionals[0])
const selected = flags.cell ?? Object.keys(CELLS)

if (!outDir || !["baseline", "after"].includes(flags.phase) || selected.some((name) => !CELLS[name])) {
	console.error("usage: run-direct-use.mjs <outDir> [--phase baseline|after] [--cell <name>]... [--skip-build]")
	console.error(`cells: ${Object.keys(CELLS).join(", ")}`)
	process.exit(64)
}

const apiKey = process.env.OPENROUTER_API_KEY

if (!apiKey) {
	console.error("OPENROUTER_API_KEY is not set; launch through `npx dotenvx run -f apps/vscode-e2e/.env.local --`")
	process.exit(64)
}

const redact = (text) => text.replaceAll(apiKey, "[REDACTED]")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const save = (file, content) => writeFile(file, redact(content))
const saveJson = (file, value) => save(file, JSON.stringify(value, null, 2) + "\n")

function readWire(file) {
	if (!existsSync(file)) {
		return []
	}

	return readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line))
}

async function waitFor(what, probe, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs

	for (;;) {
		const value = probe()

		if (value) {
			return value
		}

		if (Date.now() > deadline) {
			throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`)
		}

		await sleep(100)
	}
}

const isAlive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

function build() {
	const run = (args) => {
		const { status } = spawnSync("pnpm", ["exec", "turbo", ...args], { cwd: ROOT, stdio: "inherit" })

		if (status !== 0) {
			throw new Error(`turbo ${args.join(" ")} exited ${status}`)
		}
	}
	const common = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]

	run(["bundle", ...common])
	run(["build", "--filter=@roo-code/cli", ...common])
}

/** Starts an HTTP or SSE fixture server and resolves with the URL it reports. */
async function startHttpServer(cell, wireFile) {
	const child = spawn(
		process.execPath,
		[path.join(HERE, `${cell.server}-server.mjs`), "--transport", cell.transport, "--wire-log", wireFile],
		{ stdio: ["pipe", "pipe", "inherit"], env: { PATH: process.env.PATH, MCP_EXIT_ON_STDIN_END: "1" } },
	)

	const url = await new Promise((resolve, reject) => {
		createInterface({ input: child.stdout }).once("line", (line) => resolve(JSON.parse(line).url))
		child.once("exit", (code) => reject(new Error(`fixture server exited ${code} before listening`)))
		setTimeout(() => reject(new Error("fixture server did not report a port")), 10_000).unref()
	})

	return { url, stop: () => child.kill("SIGTERM") }
}

function stdioConfig(cell, wireFile, extra = {}) {
	return {
		type: "stdio",
		command: process.execPath,
		args: [path.join(HERE, `${cell.server}-server.mjs`)],
		env: { MCP_WIRE_LOG: wireFile },
		...extra,
	}
}

/** A temp workspace holding only `.roo/mcp.json`, and a temp HOME so no user settings leak in. */
async function createSandbox() {
	const root = await mkdtemp(path.join(tmpdir(), "roo-mcp-direct-"))
	const workspace = path.join(root, "workspace")
	const home = path.join(root, "home")
	await mkdir(path.join(workspace, ".roo"), { recursive: true })
	await mkdir(home)

	return {
		workspace,
		home,
		configFile: path.join(workspace, ".roo", "mcp.json"),
		remove: () => rm(root, { recursive: true, force: true }),
	}
}

/** Runs the CLI, collecting stream-json events (each stamped with `_t` on receipt). */
function startCli(sandbox, extraArgs, { prompt, preload } = {}) {
	const args = [
		...(preload ? ["--require", preload] : []),
		CLI,
		...extraArgs,
		"--print",
		"--output-format",
		"stream-json",
		"--ephemeral",
		"--workspace",
		sandbox.workspace,
		"--extension",
		BUNDLE_DIR,
		"--provider",
		"openrouter",
		"--model",
		flags.model,
		"--reasoning-effort",
		"disabled",
		"--consecutive-mistake-limit",
		"3",
		"--exit-on-error",
		// The CLI uses commander's passThroughOptions: anything after the prompt is not parsed as a flag.
		...(prompt ? [prompt] : []),
	]

	const env = { ...process.env, HOME: sandbox.home, RIPGREP_CONFIG_PATH: RIPGREPRC }
	delete env.NODE_ENV

	const child = spawn(process.execPath, args, { cwd: sandbox.workspace, env, stdio: ["pipe", "pipe", "pipe"] })
	const events = []
	const lines = []
	let stderr = ""

	createInterface({ input: child.stdout }).on("line", (line) => {
		lines.push(line)

		try {
			events.push({ ...JSON.parse(line), _t: Date.now() })
		} catch {
			// Non-JSON output stays in the raw transcript only.
		}
	})
	child.stderr.on("data", (chunk) => (stderr += chunk))

	const killer = setTimeout(() => child.kill("SIGKILL"), RUN_TIMEOUT_MS)
	const exit = new Promise((resolve) => {
		child.on("close", (code, signal) => {
			clearTimeout(killer)
			resolve(signal ?? code)
		})
	})

	return { child, events, exit, transcript: () => lines.join("\n") + "\n", stderr: () => stderr }
}

const GIVE_UP =
	"If the server or a tool is unavailable or returns an error, do not retry and do not try another way; " +
	"immediately finish with attempt_completion and report the error."

const connectPrompt = (nonce) =>
	`You have an MCP server named "${SERVER}". First call its "echo" tool with the text "${nonce}". ` +
	`Then read its resource "${RESOURCE_URI}". Then finish with attempt_completion, quoting both results exactly. ${GIVE_UP}`

// Without the last two sentences the model may read "slow" as a resource and never call the tool.
const slowPrompt =
	`Call the "slow" tool of the MCP server "${SERVER}" exactly once with seconds set to 10. ` +
	`Then finish with attempt_completion, quoting the result or error. ${GIVE_UP} ` +
	`"slow" is an MCP tool, not a resource: make a use_mcp_tool call, which is the function ` +
	`"mcp--${SERVER}--slow" in your tool list. Do not use access_mcp_resource.`

const echoPrompt = (nonce) =>
	`You have an MCP server named "${SERVER}". Call its "echo" tool (an MCP tool call, not a resource read) ` +
	`with the text "${nonce}", even if you made a similar call before. ` +
	`Then finish with attempt_completion, quoting the result exactly. ${GIVE_UP}`

const newNonce = () => `nonce-${randomBytes(6).toString("hex")}`

async function runOneShot(cell, sandbox, wireFile) {
	const nonce = newNonce()
	const prompt = cell.kind === "timeout" ? slowPrompt : connectPrompt(nonce)
	const cli = startCli(sandbox, ["--oneshot"], { prompt })
	const exitCode = await cli.exit
	const wire = readWire(wireFile)

	let checks

	if (flags.phase === "baseline" && cell.server === "modern") {
		checks = expectedFailureChecks(cli.events, wire)
	} else if (cell.kind === "timeout") {
		checks = timeoutChecks(cli.events, wire, cell.transport)
	} else {
		checks = [...transcriptChecks(cli.events, nonce), ...wireChecks(cell.name, flags.phase, wire)]
	}

	checks.unshift(check("cli: exited cleanly", exitCode === 0, `exit ${exitCode}`))

	return { cli, nonce, checks }
}

/** One long-lived CLI session while `.roo/mcp.json` is edited underneath it. */
async function runConfigEdits(sandbox, wireFile, writeConfig, baseConfig) {
	const cli = startCli(sandbox, ["--stdin-prompt-stream"], { preload: path.join(HERE, "cli-watch-preload.cjs") })
	const checks = []
	const steps = []
	const nonces = {}
	let request = 0

	const step = (name) => steps.push({ name, ts: Date.now() })
	const send = (command) => cli.child.stdin.write(JSON.stringify(command) + "\n")

	const prompt = async (label) => {
		nonces[label] = newNonce()
		const seen = cli.events.filter((e) => e.type === "result").length
		step(`prompt ${label}: ${nonces[label]}`)
		send({
			command: request === 0 ? "start" : "message",
			requestId: `r${++request}`,
			prompt: echoPrompt(nonces[label]),
		})
		await waitFor(
			`result of prompt ${label}`,
			() => cli.events.filter((e) => e.type === "result").length > seen || cli.child.exitCode !== null,
			120_000,
		)
	}

	const echoed = (label) => mcpResults(cli.events).some((output) => output.includes(echoText(nonces[label])))

	// A session process is one that was asked for its tool list.
	const sessions = () => [...new Set(withMethod(readWire(wireFile), "tools/list").map((r) => r.pid))]
	const newSession = (known) => waitFor("a new server process", () => sessions().find((pid) => !known.includes(pid)))
	const gone = (pid) => waitFor(`server process ${pid} to exit`, () => !isAlive(pid), 15_000)

	const attempt = async (name, action) => {
		try {
			const detail = await action()
			checks.push(check(name, true, detail))
			return true
		} catch (error) {
			checks.push(check(name, false, error.message))
			return false
		}
	}

	try {
		let first
		await attempt("initial connect", async () => {
			first = await newSession([])
			return `pid ${first}`
		})

		await prompt("initial")
		checks.push(check("transcript: echo works before edits", echoed("initial")))

		step("set disabled: true")
		await writeConfig({ ...baseConfig, disabled: true })
		await attempt("disabled: server process exits", async () => gone(first).then(() => `pid ${first}`))
		await prompt("disabled")
		checks.push(check("transcript: no echo while disabled", !echoed("disabled")))

		step("set disabled: false")
		let known = sessions()
		await writeConfig({ ...baseConfig, disabled: false })
		let second
		await attempt("re-enabled: a new server process appears", async () => {
			second = await newSession(known)
			return `pid ${second}`
		})

		step("change args")
		known = sessions()
		await writeConfig({ ...baseConfig, args: [...baseConfig.args, "--tag", "changed"] })
		let third
		await attempt("args changed: old process exits, a new one starts with the new args", async () => {
			third = await newSession(known)
			await gone(second)
			const start = readWire(wireFile).find((r) => r.pid === third && r.kind === "start")

			if (!start?.argv.includes("changed")) {
				throw new Error(`pid ${third} started without the new args`)
			}

			return `pid ${second} -> ${third}`
		})
		await prompt("changed")
		checks.push(check("transcript: echo works after args change", echoed("changed")))

		step("remove the server entry")
		await writeConfig(undefined)
		await attempt("removed: server process exits", async () => gone(third).then(() => `pid ${third}`))
		await prompt("removed")
		checks.push(check("transcript: no echo after removal", !echoed("removed")))
	} catch (error) {
		checks.push(check("config edit sequence completed", false, error.message))
	}

	if (cli.child.exitCode === null) {
		send({ command: "shutdown", requestId: "shutdown" })
		cli.child.stdin.end()
	}

	const exitCode = await cli.exit
	checks.push(check("cli: exited cleanly", exitCode === 0, `exit ${exitCode}`))

	return { cli, checks, steps }
}

async function runCell(name) {
	const cell = { name, ...CELLS[name] }
	const dir = path.join(outDir, name)
	await rm(dir, { recursive: true, force: true })
	await mkdir(dir, { recursive: true })

	const result = { cell: name, phase: flags.phase, model: flags.model, startedAt: new Date().toISOString() }

	if (flags.phase === "baseline" && name === "config-edits-modern") {
		result.status = "skipped"
		result.checks = []
		result.note = "the unmodified client cannot connect to a modern server"
		await saveJson(path.join(dir, "result.json"), result)
		return result
	}

	const sandbox = await createSandbox()
	const wireFile = path.join(dir, "wire.jsonl")
	const extra = { alwaysAllow: ALWAYS_ALLOW, ...(cell.kind === "timeout" && { timeout: 2 }) }
	let server

	try {
		let config

		if (cell.transport === "stdio") {
			config = stdioConfig(cell, wireFile, extra)
		} else {
			server = await startHttpServer(cell, wireFile)
			config = { type: cell.transport === "sse" ? "sse" : "streamable-http", url: server.url, ...extra }
		}

		const writeConfig = async (entry) => {
			const content = JSON.stringify({ mcpServers: entry ? { [SERVER]: entry } : {} }, null, 2)
			await writeFile(sandbox.configFile, content)
		}

		await writeConfig(config)
		await saveJson(path.join(dir, "mcp.json"), { mcpServers: { [SERVER]: config } })

		const run =
			cell.kind === "config"
				? await runConfigEdits(sandbox, wireFile, writeConfig, config)
				: await runOneShot(cell, sandbox, wireFile)

		await save(path.join(dir, "transcript.ndjson"), run.cli.transcript())
		await save(
			path.join(dir, "events-timed.ndjson"),
			run.cli.events.map((e) => JSON.stringify(e)).join("\n") + "\n",
		)
		await save(path.join(dir, "stderr.log"), run.cli.stderr())

		result.checks = run.checks
		result.nonce = run.nonce
		result.steps = run.steps
		result.mcpResults = mcpResults(run.cli.events)
		result.status = run.checks.every((c) => c.pass) ? "pass" : "fail"
		result.expected = flags.phase === "baseline" && cell.server === "modern" ? "fails to connect" : "works"
	} catch (error) {
		result.status = "error"
		result.checks = [check("runner", false, error.stack ?? String(error))]
	} finally {
		server?.stop()

		// Stdio fixtures exit when the CLI closes their stdin. Stop any that did not.
		await sleep(1000)
		const records = readWire(wireFile)
		const exited = new Set(records.filter((r) => r.kind === "exit").map((r) => r.pid))
		result.leftoverPids = [...new Set(records.map((r) => r.pid))].filter((pid) => !exited.has(pid) && isAlive(pid))
		result.leftoverPids.forEach((pid) => process.kill(pid, "SIGTERM"))

		await sandbox.remove()
	}

	result.finishedAt = new Date().toISOString()
	await saveJson(path.join(dir, "result.json"), result)

	return result
}

function environment() {
	const git = (...args) => execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).trim()
	const bundle = path.join(BUNDLE_DIR, "extension.js")

	return {
		head: git("rev-parse", "HEAD"),
		uncommitted: git("status", "--porcelain").split("\n").filter(Boolean),
		node: process.version,
		bundle: {
			path: path.relative(ROOT, bundle),
			modified: statSync(bundle).mtime.toISOString(),
			sha256: createHash("sha256").update(readFileSync(bundle)).digest("hex"),
			builtByThisRun: !flags["skip-build"],
		},
	}
}

/** Compares the MCP results of the legacy cells with an earlier baseline run, if one sits next to this one. */
function compareWithBaseline(results) {
	const baselineDir = path.join(path.dirname(outDir), "baseline")

	if (flags.phase !== "after") {
		return
	}

	for (const result of results.filter((r) => CELLS[r.cell].kind === "connect" && CELLS[r.cell].server === "legacy")) {
		const file = path.join(baselineDir, result.cell, "result.json")

		if (!existsSync(file)) {
			result.baselineComparison = "no baseline result"
			continue
		}

		const baseline = JSON.parse(readFileSync(file, "utf8"))
		const normalize = (run) => [...new Set((run.mcpResults ?? []).map((o) => o.replaceAll(run.nonce, "<nonce>")))]
		const same = JSON.stringify(normalize(baseline).sort()) === JSON.stringify(normalize(result).sort())
		result.baselineComparison = same ? "identical MCP results" : "MCP results differ"

		result.checks.push(check("transcript: MCP results identical to baseline", same))
		result.status = result.status === "pass" && !same ? "fail" : result.status
	}
}

/** Summarises every result.json in outDir, so single-cell reruns update the same summary. */
async function writeSummary(env) {
	const results = readdirSync(outDir, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && CELLS[entry.name])
		.map((entry) => path.join(outDir, entry.name, "result.json"))
		.filter(existsSync)
		.map((file) => JSON.parse(readFileSync(file, "utf8")))
		.sort((a, b) => Object.keys(CELLS).indexOf(a.cell) - Object.keys(CELLS).indexOf(b.cell))

	await saveJson(path.join(outDir, "summary.json"), { phase: flags.phase, environment: env, results })

	const lines = [
		`# Direct-use run: ${flags.phase}`,
		"",
		`- HEAD: ${env.head}${env.uncommitted.length ? ` with ${env.uncommitted.length} uncommitted paths` : ""}`,
		`- Bundle: ${env.bundle.path}, ${env.bundle.modified}, sha256 ${env.bundle.sha256.slice(0, 16)}`,
		"",
		"| Cell | Expected | Result | Failed checks |",
		"|---|---|---|---|",
		...results.map((r) => {
			const failed = r.checks
				.filter((c) => !c.pass)
				.map((c) => `${c.name}${c.detail ? ` (${c.detail.split("\n")[0]})` : ""}`)

			return `| ${r.cell} | ${r.expected ?? "-"} | ${r.status.toUpperCase()} | ${failed.join("; ") || r.note || ""} |`
		}),
		"",
	]

	await save(path.join(outDir, "summary.md"), lines.join("\n"))
}

await mkdir(outDir, { recursive: true })

if (!flags["skip-build"]) {
	build()
}

for (const file of [CLI, path.join(BUNDLE_DIR, "extension.js")]) {
	if (!existsSync(file)) {
		console.error(`Missing build output ${file}; run without --skip-build`)
		process.exit(1)
	}
}

const env = environment()
const results = []

// Sequential on purpose: one CLI and one model conversation at a time.
for (const name of selected) {
	console.log(`[direct-use] ${name} ...`)
	const result = await runCell(name)
	results.push(result)
	console.log(`[direct-use] ${name}: ${result.status.toUpperCase()}`)

	for (const failed of result.checks.filter((c) => !c.pass)) {
		console.log(redact(`[direct-use]   FAIL ${failed.name}: ${failed.detail}`))
	}
}

compareWithBaseline(results)

for (const result of results) {
	await saveJson(path.join(outDir, result.cell, "result.json"), result)
}

await writeSummary(env)
console.log(`[direct-use] summary: ${path.join(outDir, "summary.md")}`)
process.exit(results.every((r) => r.status === "pass" || r.status === "skipped") ? 0 : 1)
