# MCP verification fixtures

Real server processes and a runner for checking Roo Code's MCP client by direct use and end to end.

| File                 | What it is                                                                                               |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `modern-server.mjs`  | `@modelcontextprotocol/server` 2.5.0 with `legacy: "reject"`: 2026-07-28 only. stdio and Streamable HTTP |
| `legacy-server.mjs`  | `@modelcontextprotocol/sdk` 1.12.0: stdio, Streamable HTTP (`/mcp`) and SSE (`/sse`)                     |
| `run-direct-use.mjs` | Drives `apps/cli` with a real model against both, one cell at a time                                     |
| `watch-files.cjs`    | File watching for the CLI, preloaded for the `config-edits` cell only                                    |

Both servers expose the same instructions, the tools `echo` and `slow` (10 s), one resource and one resource
template, and append every inbound message, HTTP method and header set, and process start and exit to a JSONL wire log
(`--log <file>` or `MCP_WIRE_LOG`). HTTP servers bind port 0 and print `{"port":N}`.

## Direct use (CLI)

Run from the repository root with Node 20. The key is read from `apps/vscode-e2e/.env.local`.

```sh
# Before the client migration
npx dotenvx run -f apps/vscode-e2e/.env.local -- node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/baseline

# After it
npx dotenvx run -f apps/vscode-e2e/.env.local -- node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/after
```

Do not wrap this in `heavy.sh`: the runner queues the build and then the cells through it itself (from
`../_shared/heavy.sh`, or `MCP_HEAVY_SH`). It can wait a long time for a slot, so give it a long timeout or run it in
the background.

Options:

- `--cell <name>[,<name>]`: `modern-stdio`, `modern-http`, `legacy-stdio`, `legacy-http`, `legacy-sse`,
  `timeout-modern-http`, `timeout-modern-stdio`, `config-edits`
- `--skip-build`: reuse `src/dist` and `apps/cli/dist`. Never use it for the first run after a code change
- `--expect baseline|after`: needed only if the evidence directory has another name
- `MCP_DIRECT_USE_MODEL`: OpenRouter model id (default `openai/gpt-4.1`)

Each cell gets a fresh temporary workspace holding only `.roo/mcp.json`, and runs the CLI in `ask` mode, which cannot
run commands or edit files.

### Reading the result

Per cell, `<evidence>/<cell>/` holds `transcript.jsonl` (CLI output), `timeline.jsonl` (the same with receive times),
`wire.jsonl`, `mcp.json.history`, `stderr.log` and `result.json` (every check). `summary.md` is the table; a run of
selected cells writes `summary-<cells>.md` instead.

`PASS` means every check held. With `baseline`, the modern and timeout cells are expected to `FAIL` because the old
client cannot connect to a 2026-07-28-only server; the `As expected` column says whether that is what happened. The exit
code is 0 only if every cell matched its phase. The wire expectations for legacy stdio, legacy Streamable HTTP and
`config-edits` differ by phase: the baseline client sends no `server/discover` probe.

### `config-edits` and the CLI

`apps/cli` runs the extension against `packages/vscode-shim`, whose `createFileSystemWatcher` never fires. Unaided, the
CLI ignores every edit to `mcp.json`. For this one cell the runner preloads `watch-files.cjs`, which makes that host
function watch literal file paths as VS Code does. The hub code being exercised is unchanged. The cell uses the legacy
stdio server so that baseline and after are comparable.

## End to end (VS Code)

`use-mcp-tool.test.ts` uses the third-party `uvx mcp-server-time` (put `uvx` on `PATH`).
`use-mcp-tool-modern.test.ts` uses `modern-server.mjs` and needs `node` on `PATH`. Build first, then run one file at a
time:

`test:run` also bundles `@roo-code/types` from source into `out/node_modules/`. The suite is compiled to CommonJS, and
the package's own CJS build cannot be loaded: it requires `ai-sdk-provider-poe/code`, which is exported for `import`
only.

```sh
HEAVY=../_shared/heavy.sh
$HEAVY pnpm exec turbo bundle --filter=roo-cline --concurrency=2
$HEAVY pnpm --filter @roo-code/vscode-webview build
TEST_FILE=use-mcp-tool.test $HEAVY --lock e2e pnpm --filter @roo-code/vscode-e2e test:run
TEST_FILE=use-mcp-tool-modern.test $HEAVY --lock e2e pnpm --filter @roo-code/vscode-e2e test:run
```
