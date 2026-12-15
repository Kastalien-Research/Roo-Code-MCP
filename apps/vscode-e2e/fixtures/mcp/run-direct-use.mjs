#!/usr/bin/env node
/**
 * Direct use of the MCP client through the CLI, against the fixture servers.
 *
 * Run from the repository root with plain node. Do NOT wrap this script in
 * heavy.sh: it queues the build and the matrix through heavy.sh itself, and
 * nesting would hold one slot while waiting for another.
 *
 *   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/baseline
 *   node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/after
 *
 * The mode (baseline | after) is the evidence directory's name unless --mode is
 * given. The CLI is started under `dotenvx run -f apps/vscode-e2e/.env.local`,
 * so the OpenRouter key exists only in the CLI's environment; this script never
 * reads it.
 *
 * Each CLI process gets its own empty temporary HOME, so none of the user's
 * global skills, rules, modes or settings can reach a run.
 *
 * Options:
 *   --mode baseline|after  after adds the 2026-07-28 wire checks and exits 1 on any FAIL
 *   --skip-build           use the bundle and CLI that are already built
 *   --cells a,b            run only these cells
 *   --model <id>           OpenRouter model (default openai/gpt-4.1)
 *   --env-file <path>      dotenv file holding OPENROUTER_API_KEY
 *   --cli <path>           CLI entry point (default apps/cli/dist/index.js)
 *   --heavy <path>|none    host-safety queue (default ../_shared/heavy.sh if present)
 */
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomBytes } from "node:crypto"
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"

import {
	echoCalls,
	mcpResults,
	parseJsonLines,
	protocolChecks,
	readWire,
	rpcMessages,
	skillChecks,
	timeoutChecks,
	toolAndResourceChecks,
} from "./checks.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, "../../../..")

const { values: flags, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		mode: { type: "string" },
		"skip-build": { type: "boolean", default: false },
		"in-heavy": { type: "boolean", default: false },
		cells: { type: "string" },
		model: { type: "string", default: "openai/gpt-4.1" },
		"env-file": { type: "string", default: path.join(repo, "apps/vscode-e2e/.env.local") },
		cli: { type: "string", default: path.join(repo, "apps/cli/dist/index.js") },
		heavy: { type: "string" },
	},
})

const fail = (message) => {
	console.error(message)
	process.exit(2)
}

if (positionals.length !== 1) fail("usage: run-direct-use.mjs <evidence-dir> [options]")

const out = path.resolve(positionals[0])
const mode = flags.mode ?? path.basename(out)
if (mode !== "baseline" && mode !== "after") fail("--mode must be baseline or after")
const after = mode === "after"

const sharedHeavy = path.resolve(repo, "../_shared/heavy.sh")
const heavy = flags.heavy === "none" ? undefined : (flags.heavy ?? (existsSync(sharedHeavy) ? sharedHeavy : undefined))

const env = {
	...process.env,
	RIPGREP_CONFIG_PATH: process.env.RIPGREP_CONFIG_PATH ?? path.join(os.homedir(), ".claude/ripgreprc"),
	USE_BUILTIN_RIPGREP: "0",
}
// The extension skips its config watchers under NODE_ENV=test.
delete env.NODE_ENV

mkdirSync(out, { recursive: true })

// ---------------------------------------------------------------------------
// Build, then queue the matrix as one heavy step.
// ---------------------------------------------------------------------------

function step(command, args) {
	const [bin, argv] = heavy ? [heavy, [command, ...args]] : [command, args]
	const result = spawnSync(bin, argv, { cwd: repo, env, stdio: "inherit" })
	return result.status ?? 1
}

if (!flags["in-heavy"]) {
	if (!flags["skip-build"]) {
		const turbo = ["--concurrency=2", "--log-order", "grouped", "--output-logs", "new-only"]

		for (const task of [["bundle"], ["build", "--filter=@roo-code/cli"]]) {
			const status = step("pnpm", ["exec", "turbo", ...task, ...turbo])
			if (status !== 0) {
				writeFileSync(path.join(out, "summary.txt"), `FAIL build: turbo ${task.join(" ")} exited ${status}\n`)
				process.exit(status)
			}
		}
	}

	process.exit(step(process.execPath, [fileURLToPath(import.meta.url), ...process.argv.slice(2), "--in-heavy"]))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const extension = path.join(repo, "src/dist")
const bundle = path.join(extension, "extension.js")
const dotenvx = path.join(repo, "node_modules/.bin/dotenvx")
const envFile = path.resolve(flags["env-file"])

for (const file of [flags.cli, bundle, dotenvx, envFile]) {
	if (!existsSync(file)) fail(`missing: ${file}`)
}

const redact = (text) => text.replace(/sk-or-[A-Za-z0-9_-]+/g, "[REDACTED]")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const token = (prefix) => `${prefix}-${randomBytes(6).toString("hex")}`

async function until(condition, timeoutMs) {
	const deadline = Date.now() + timeoutMs
	for (;;) {
		const value = condition()
		if (value) return value
		if (Date.now() > deadline) return undefined
		await sleep(100)
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

/** Start an HTTP/SSE fixture on an ephemeral port and wait for it to report it. */
async function startServer(script, transport, wireFile, marker) {
	const child = spawn(
		process.execPath,
		[path.join(here, script), "--transport", transport, "--log", wireFile, "--marker", marker],
		{ cwd: here, env, stdio: ["ignore", "pipe", "inherit"] },
	)
	let port
	createInterface({ input: child.stdout }).once("line", (line) => (port = JSON.parse(line).port))
	if (!(await until(() => port, 15_000))) {
		child.kill()
		throw new Error(`${script} (${transport}) did not report a port`)
	}
	return { child, port }
}

/**
 * The environment of one CLI run. The CLI and the extension find the user's
 * global configuration (`~/.roo`, `~/.agents`, `~/.vscode-mock`) through HOME.
 * Inherited ROO_* and XDG_* variables could point back at it, and an inherited
 * key would take precedence over the one dotenvx loads.
 */
function isolatedEnv(home) {
	const inherited = Object.entries(env).filter(([name]) => !/^(ROO_|XDG_|OPENROUTER_API_KEY$)/.test(name))
	return { ...Object.fromEntries(inherited), HOME: home, USERPROFILE: home }
}

/** Every SKILL.md under a directory; skills are only discovered in HOME and the workspace. */
const skillFiles = (dir) =>
	readdirSync(dir, { recursive: true })
		.filter((file) => path.basename(file) === "SKILL.md")
		.map((file) => path.join(dir, file))

/** One CLI process in its own process group, with its transcript saved as it arrives. */
function startCli(cellDir, workspace, args, { watchShim = false } = {}) {
	const transcript = path.join(cellDir, "transcript.jsonl")
	const stderr = path.join(cellDir, "stderr.log")
	const nodeArgs = watchShim ? ["--import", pathToFileURL(path.join(here, "cli-watch-shim.mjs")).href] : []
	const argv = [
		...["run", "-q", "-f", envFile, "--", process.execPath, ...nodeArgs, path.resolve(flags.cli)],
		...["--print", "--output-format", "stream-json", "--ephemeral", "--exit-on-error"],
		// `ask` mode offers MCP and read tools only: nothing here may run commands.
		...["--workspace", workspace, "--extension", extension, "--mode", "ask"],
		...["--provider", "openrouter", "--model", flags.model, "--reasoning-effort", "disabled"],
		...args,
	]

	writeFileSync(transcript, "")
	writeFileSync(stderr, "")

	const home = mkdtempSync(path.join(os.tmpdir(), "roo-mcp-home-"))
	const child = spawn(dotenvx, argv, {
		cwd: workspace,
		env: { ...isolatedEnv(home), ROO_FIXTURE_WATCH_LOG: path.join(cellDir, "watch.jsonl") },
		stdio: ["pipe", "pipe", "pipe"],
		detached: true,
	})
	const events = []
	const session = { child, events, exitCode: undefined }

	createInterface({ input: child.stdout }).on("line", (line) => {
		appendFileSync(transcript, redact(line) + "\n")
		events.push(...parseJsonLines(line))
	})
	child.stderr.on("data", (data) => appendFileSync(stderr, redact(String(data))))
	child.stdin.on("error", () => {})

	const exited = new Promise((resolve) => {
		child.on("error", () => resolve(-1))
		child.on("close", (code, signal) => resolve(code ?? signal))
	}).then((code) => {
		// Record what could have filled the skills list, before HOME is removed.
		writeFileSync(path.join(cellDir, "skill-files.json"), JSON.stringify([home, workspace].flatMap(skillFiles)))
		rmSync(home, { recursive: true, force: true, maxRetries: 5 })
		return (session.exitCode = code)
	})

	const signal = (name) => {
		try {
			process.kill(-child.pid, name)
		} catch {
			// The group is already gone.
		}
	}

	session.send = (command) => child.stdin.write(JSON.stringify(command) + "\n")
	session.wait = async (timeoutMs) => {
		const done = await Promise.race([exited, sleep(timeoutMs).then(() => "timeout")])
		if (done === "timeout") {
			signal("SIGTERM")
			await Promise.race([exited, sleep(5000)])
			signal("SIGKILL")
		}
		return done
	}

	return session
}

/**
 * Whether the model finished a turn. It may report with attempt_completion or
 * ask a follow-up question instead; which one is not client behaviour.
 */
const endsTurn = (event) => event.type === "result" || (event.subtype === "followup" && event.done === true)

/** Send one prompt on a stdin-stream session and wait for the model to finish the turn. */
async function turn(session, command, requestId, prompt) {
	const from = session.events.length
	const failed = () =>
		session.events
			.slice(from)
			.find((e) => e.type === "control" && e.subtype === "error" && e.requestId === requestId)

	session.send({ command, requestId, prompt })

	await until(() => session.events.slice(from).some(endsTurn) || failed() || session.exitCode !== undefined, 180_000)

	if (command === "message" && failed()?.code === "no_active_task") {
		return turn(session, "start", `${requestId}-start`, prompt)
	}

	return session.events.slice(from)
}

const writeConfig = (file, servers) => {
	writeFileSync(`${file}.tmp`, JSON.stringify({ mcpServers: servers }, null, 2))
	renameSync(`${file}.tmp`, file)
}

const stdioServer = (script, wireFile, marker) => ({
	command: process.execPath,
	args: [path.join(here, script), "--transport", "stdio", "--log", wireFile, "--marker", marker],
	alwaysAllow: ["echo", "slow"],
})

const RULES =
	'Use only the tools of the MCP server "fixture" and attempt_completion. If something is unavailable or fails, do not retry and do not try another way: report it with attempt_completion.'

const echoAndRead = (nonce) =>
	`Call the MCP server "fixture" tool "echo" with the argument text set to "${nonce}". Then read its resource with URI "fixture://marker". Then call attempt_completion, quoting both results. ${RULES}`

const echoOnly = (nonce) =>
	`Call the MCP server "fixture" tool "echo" with the argument text set to "${nonce}", then call attempt_completion quoting the result. ${RULES}`

/** Fresh workspace, wire log and (for HTTP/SSE) server for one cell. */
async function withCell(name, { era, transport }, body) {
	const cellDir = path.join(out, name)
	rmSync(cellDir, { recursive: true, force: true })
	mkdirSync(cellDir, { recursive: true })

	const workspace = mkdtempSync(path.join(os.tmpdir(), "roo-mcp-direct-"))
	mkdirSync(path.join(workspace, ".roo"))

	const wireFile = path.join(cellDir, "wire.jsonl")
	const configFile = path.join(workspace, ".roo", "mcp.json")
	const marker = token("marker")
	const script = `${era}-server.mjs`
	let server
	let entry

	try {
		if (transport === "stdio") {
			entry = stdioServer(script, wireFile, marker)
		} else {
			server = await startServer(script, transport, wireFile, marker)
			entry = {
				type: transport === "sse" ? "sse" : "streamable-http",
				url: `http://127.0.0.1:${server.port}/${transport === "sse" ? "sse" : "mcp"}`,
				alwaysAllow: ["echo", "slow"],
			}
		}

		return await body({ cellDir, workspace, wireFile, configFile, marker, entry })
	} finally {
		server?.child.kill()

		if (existsSync(configFile)) writeFileSync(path.join(cellDir, "mcp.json"), readFileSync(configFile))
		rmSync(workspace, { recursive: true, force: true })

		// Stdio fixtures are descendants of the CLI; none may outlive the cell.
		for (const pid of new Set(readWire(wireFile).map((e) => e.pid))) {
			if (alive(pid)) process.kill(pid, "SIGKILL")
		}
	}
}

const cliExit = (code) => ({ name: "cli: exit code 0", ok: code === 0, detail: code })

// ---------------------------------------------------------------------------
// Cells
// ---------------------------------------------------------------------------

function useCell(name, era, transport) {
	return () =>
		withCell(name, { era, transport }, async ({ cellDir, workspace, wireFile, configFile, marker, entry }) => {
			writeConfig(configFile, { fixture: entry })
			const nonce = token("nonce")
			const cli = startCli(cellDir, workspace, ["--oneshot", echoAndRead(nonce)])
			const code = await cli.wait(240_000)
			const wire = readWire(wireFile)

			return [
				cliExit(code),
				...toolAndResourceChecks({ wire, events: cli.events, nonce, marker }),
				...(after ? protocolChecks(name, wire) : []),
			]
		})
}

function timeoutCell(name, transport) {
	return () =>
		withCell(name, { era: "modern", transport }, async ({ cellDir, workspace, wireFile, configFile, entry }) => {
			writeConfig(configFile, { fixture: { ...entry, timeout: 2 } })
			const prompt = `Call the MCP server "fixture" tool "slow" exactly once, with no arguments. Then call attempt_completion, quoting the result or the error. ${RULES}`
			const cli = startCli(cellDir, workspace, ["--oneshot", prompt])
			const code = await cli.wait(240_000)

			return [cliExit(code), ...timeoutChecks({ wire: readWire(wireFile), events: cli.events, transport, after })]
		})
}

/** Edit `.roo/mcp.json` while one CLI session stays open. */
function configCell(name, era, edit) {
	return () =>
		withCell(name, { era, transport: "stdio" }, async ({ cellDir, workspace, wireFile, configFile, entry }) => {
			writeConfig(configFile, { fixture: entry })
			const checks = []
			const check = (label, ok, detail) => {
				checks.push({ name: label, ok: Boolean(ok), ...(detail !== undefined && { detail }) })
				return Boolean(ok)
			}
			const cli = startCli(cellDir, workspace, ["--stdin-prompt-stream"], { watchShim: true })

			try {
				const first = token("nonce")
				const firstEvents = await turn(cli, "start", "1", echoOnly(first))
				const pid = echoCalls(readWire(wireFile), first)[0]?.pid
				const connected = check(
					"before edit: echo answered by the server",
					pid && mcpResults(firstEvents).some((r) => r.includes(`echo: ${first}`)),
				)
				if (!connected) return checks

				const editedAt = Date.now()
				writeConfig(
					configFile,
					{
						disable: { fixture: { ...entry, disabled: true } },
						args: { fixture: { ...entry, args: [...entry.args, "--tag", "edited"] } },
						remove: {},
					}[edit],
				)

				check("wire: old server process exits", await until(() => !alive(pid), 20_000))

				const startsSinceEdit = () => readWire(wireFile).filter((e) => e.kind === "start" && e.ts >= editedAt)

				if (edit === "args") {
					const reconnected = await until(
						() =>
							rpcMessages(readWire(wireFile)).find(
								(m) => m.ts >= editedAt && m.pid !== pid && m.method === "resources/templates/list",
							),
						30_000,
					)
					check("wire: a new process connects", reconnected)
					check(
						"wire: it was started with the new args",
						startsSinceEdit().some((e) => e.argv.includes("edited")),
					)
				} else {
					await sleep(3000)
					check("wire: no new process is started", startsSinceEdit().length === 0)
				}

				const second = token("nonce")
				const secondEvents = await turn(cli, "message", "2", echoOnly(second))
				const answered = mcpResults(secondEvents).some((r) => r.includes(`echo: ${second}`))
				const calls = echoCalls(readWire(wireFile), second)

				if (edit === "args") {
					check("transcript: echo answered after reconnect", answered)
					check(
						"wire: by the new process",
						calls.some((m) => m.pid !== pid),
					)
				} else {
					// Without this, the two checks below would pass if the prompt never reached the model.
					check("transcript: the model took a second turn", secondEvents.some(endsTurn))
					check("transcript: no echo result from the server", !answered)
					check("wire: no tools/call after the edit", calls.length === 0)
				}

				return checks
			} finally {
				cli.send({ command: "shutdown", requestId: "3" })
				cli.child.stdin.end()
				checks.push(cliExit(await cli.wait(30_000)))
			}
		})
}

const cells = {
	"modern-stdio": useCell("modern-stdio", "modern", "stdio"),
	"modern-http": useCell("modern-http", "modern", "http"),
	"legacy-stdio": useCell("legacy-stdio", "legacy", "stdio"),
	"legacy-http": useCell("legacy-http", "legacy", "http"),
	"legacy-sse": useCell("legacy-sse", "legacy", "sse"),
	"timeout-modern-http": timeoutCell("timeout-modern-http", "http"),
	"timeout-modern-stdio": timeoutCell("timeout-modern-stdio", "stdio"),
	...Object.fromEntries(
		["legacy", "modern"].flatMap((era) =>
			["disable", "args", "remove"].map((edit) => {
				const name = `config-${edit}-${era}-stdio`
				return [name, configCell(name, era, edit)]
			}),
		),
	),
}

const selected = flags.cells?.split(",") ?? Object.keys(cells)
const unknown = selected.filter((name) => !cells[name])
if (unknown.length) fail(`unknown cells: ${unknown.join(", ")}\nknown: ${Object.keys(cells).join(", ")}`)

const git = (...args) => spawnSync("git", args, { cwd: repo, encoding: "utf8" }).stdout.trim()
const summary = path.join(out, "summary.txt")
const report = (line) => {
	appendFileSync(summary, line + "\n")
	console.log(line)
}

writeFileSync(summary, "")
report(`mode: ${mode}`)
report(`date: ${new Date().toISOString()}`)
report(`head: ${git("rev-parse", "HEAD")}${git("status", "--porcelain") ? " (dirty)" : ""}`)
report(`model: ${flags.model}`)
report(`bundle: ${bundle} sha256=${createHash("sha256").update(readFileSync(bundle)).digest("hex")}`)
report("home: a fresh temporary directory per CLI process")
report("config-* cells emulate VS Code file watchers in the CLI (cli-watch-shim.mjs)")

let failures = 0

for (const name of selected) {
	let checks
	try {
		checks = await cells[name]()
	} catch (error) {
		checks = [{ name: "runner", ok: false, detail: String(error?.stack ?? error) }]
	}

	checks.push(...skillChecks(path.join(out, name)))

	const failed = checks.filter((c) => !c.ok)
	const ok = failed.length === 0
	if (!ok) failures++

	const wire = readWire(path.join(out, name, "wire.jsonl"))
	mkdirSync(path.join(out, name), { recursive: true })
	writeFileSync(
		path.join(out, name, "result.txt"),
		redact(
			[
				`${ok ? "PASS" : "FAIL"} ${name}`,
				...checks.map(
					(c) =>
						`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.detail !== undefined ? ` [${JSON.stringify(c.detail)}]` : ""}`,
				),
				`  methods received: ${rpcMessages(wire)
					.map((m) => m.method)
					.join(" ")}`,
			].join("\n") + "\n",
		),
	)
	report(`${ok ? "PASS" : "FAIL"} ${name}${failed.length ? `: ${failed.map((c) => c.name).join("; ")}` : ""}`)
}

report(`${selected.length - failures}/${selected.length} cells passed`)
// A baseline run records what the unmodified client does; failures are data.
process.exit(after && failures ? 1 : 0)
