# MCP fixture servers and direct-use runner

Real server processes for checking Roo's MCP client, with a real model.

| File                 | What it is                                                                              |
| -------------------- | --------------------------------------------------------------------------------------- |
| `modern-server.mjs`  | `@modelcontextprotocol/server` 2.5.0, `legacy: "reject"` (2026-07-28 only); stdio, HTTP |
| `legacy-server.mjs`  | `@modelcontextprotocol/sdk` 1.12.0; stdio, Streamable HTTP, SSE                         |
| `common.mjs`         | Shared surface, wire log, stdin tap, HTTP listener                                      |
| `smoke.mjs`          | Starts every server/transport and probes it; no model needed                            |
| `run-direct-use.mjs` | The CLI matrix                                                                          |
| `host-preload.mjs`   | Loaded into the CLI process: records hub state, emulates the config file watcher        |

Surface: an instructions string, tools `echo` and `slow` (`seconds`, default 10), resource `fixture://greeting`,
template `fixture://items/{id}`.

Server arguments: `--transport stdio|http|sse --log <wire.jsonl> [--tag <text>]` (`MCP_WIRE_LOG` also sets the log).
HTTP and SSE servers bind port 0 and print `{"port":N,"url":"..."}` as their first stdout line. The wire log records
process start/exit, every inbound message, and for HTTP every method, header set and how the response ended.

## Direct-use matrix

From the worktree root, on Node 20.19.2:

```sh
node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/baseline --phase baseline
node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/after --phase after
```

Do **not** wrap the runner in `heavy.sh`. It runs `heavy.sh` itself, once per step, so that it never holds one slot
while waiting for a second: two turbo builds (`bundle --filter=roo-cline`, `build --filter=@roo-code/cli...`), then the
matrix. `ROO_HEAVY` overrides the helper's path (default `../_shared/heavy.sh` beside the worktree).

Options: `--cells a,b`, `--skip-build`, `--no-watcher-shim`. `ROO_MATRIX_MODEL` overrides the OpenRouter model
(default `openai/gpt-4.1`, the one the e2e suite uses). The exit code is 0 only if every selected cell passes.

Cells: `modern-stdio`, `modern-http`, `legacy-stdio`, `legacy-http`, `legacy-sse`, `timeout-modern-http`,
`timeout-modern-stdio`, `config-edits-legacy-stdio`, `config-edits-modern-stdio`.

`--phase baseline` expects a legacy stdio/HTTP connection to send `initialize` with no probe; `after` expects a
`server/discover` probe first. Everything else is judged the same in both phases, so the modern cells, both timeout
cells and `config-edits-modern-stdio` are expected to fail on the unmigrated client.

### How the CLI runs the local extension

The CLI is built to `apps/cli/dist/index.js` and pointed at the bundle with `--extension src/dist`:

```sh
npx dotenvx run -f apps/vscode-e2e/.env.local -- node --import apps/vscode-e2e/fixtures/mcp/host-preload.mjs \
    apps/cli/dist/index.js --print --oneshot --output-format stream-json --ephemeral --exit-on-error \
    --workspace "$TEMP_WORKSPACE" --extension "$PWD/src/dist" --provider openrouter --model openai/gpt-4.1 \
    --mode code --reasoning-effort disabled "<prompt>"
```

The CLI reads `OPENROUTER_API_KEY` from the environment that dotenvx provides. Each cell gets a fresh temp workspace
holding only `.roo/mcp.json` and a fresh temp `HOME`, and `RIPGREP_CONFIG_PATH` is set for the extension's ripgrep.
Tools need `alwaysAllow` in `mcp.json` to be auto-approved.

### The file watcher shim

`createFileSystemWatcher` in `packages/vscode-shim` returns a watcher that never fires, so a CLI-hosted hub cannot
notice an edit to `.roo/mcp.json`, before or after any client change. For the config-edit cells only, `host-preload.mjs`
replaces it with a polling watcher (VS Code provides this natively). The hub code that reacts to the edit is the
unmodified bundle. Those results carry `watcherShim: true`; `--no-watcher-shim` turns it off.

The config-edit cells keep one CLI session open with `--stdin-prompt-stream` and, in order: change `args`, set
`disabled: true`, clear it, and remove the entry. A completed task stays open in the CLI, so turns after the first are
`message` commands continuing it, and a follow-up question from the model also ends a turn.

### Output

`<dir>/summary.json` (phase, model, git head, bundle hash, per-cell checks), `<dir>/build.log`, and per cell:
`result.json`, `mcp*.json`, `transcript.jsonl`, `transcript.timed.jsonl`, `wire.jsonl`, `server-state.jsonl` (the
hub's `mcpServers` messages: status, instructions, tools, resources, templates), `cli.stderr.log`.

## End to end in VS Code

```sh
SHARED=../_shared
$SHARED/heavy.sh pnpm exec turbo bundle --concurrency=2 --log-order grouped --output-logs new-only
$SHARED/heavy.sh pnpm --filter @roo-code/vscode-webview build
PATH="$HOME/.local/bin:$PATH" TEST_FILE=use-mcp-tool.test \
    $SHARED/heavy.sh --lock e2e pnpm --filter @roo-code/vscode-e2e test:run
PATH="$HOME/.local/bin:$PATH" TEST_FILE=use-mcp-tool-fixtures.test MCP_E2E_EVIDENCE_DIR="$PWD/mcp-evidence/after/e2e" \
    $SHARED/heavy.sh --lock e2e pnpm --filter @roo-code/vscode-e2e test:run
```

`use-mcp-tool.test.ts` needs `uvx` on `PATH`. It is enabled as written: its prompts ask for filesystem-server tools
while its config defines only `mcp-server-time`, so judge its result against the baseline run.
