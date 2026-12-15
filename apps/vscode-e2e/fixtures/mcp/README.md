# MCP client verification fixtures

| File                                    | What it is                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| `modern-server.mjs`                     | `@modelcontextprotocol/server` 2.5.0, `legacy: "reject"`; `--transport stdio\|http`          |
| `legacy-server.mjs`                     | `@modelcontextprotocol/sdk` 1.12.0; `--transport stdio\|http\|sse`                           |
| `surface.mjs`                           | The tools (`echo`, `slow`), resource, template and instructions both serve, and the wire log |
| `run-direct-use.mjs`, `wire-checks.mjs` | Runs the direct-use matrix through `apps/cli` and checks each cell                           |
| `cli-watch-preload.cjs`                 | Gives the CLI working MCP config file watchers (config-edit cells only)                      |

The wire log is JSONL, written to the file named by `--wire-log` or `MCP_WIRE_LOG`. HTTP and SSE servers bind port 0 and
print `{"port":…,"url":…}` as their first stdout line.

## Running the matrix

From the repository root. It builds the bundle and the CLI, calls a real model and takes several minutes, so start it
through the heavy-step queue (`heavy.sh`) on a shared machine. The runner calls turbo itself; do not wrap it in a second
queue slot.

```sh
heavy.sh npx dotenvx run -f apps/vscode-e2e/.env.local -- \
    node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/baseline --phase baseline

heavy.sh npx dotenvx run -f apps/vscode-e2e/.env.local -- \
    node apps/vscode-e2e/fixtures/mcp/run-direct-use.mjs mcp-evidence/after --phase after
```

- `--cell <name>` (repeatable) runs only those cells. The summary covers every cell that has a result in the directory.
- `--skip-build` reuses `src/dist` and `apps/cli/dist`.
- `--model <id>` changes the OpenRouter model (default `openai/gpt-4.1`).

Cells: `modern-stdio`, `modern-http`, `legacy-stdio`, `legacy-http`, `legacy-sse`, `timeout-modern-http`,
`timeout-modern-stdio`, `config-edits-legacy`, `config-edits-modern`. Exit code 0 means every cell run passed or was
skipped.

In `--phase baseline` the client is still the old one: the modern cells pass when the connection **fails**, and
`config-edits-modern` is skipped. In `--phase after`, the MCP results of the legacy cells are also compared with
`../baseline/` next to the output directory.

Each cell directory holds `transcript.ndjson`, `events-timed.ndjson` (the same events stamped on receipt), `wire.jsonl`,
`mcp.json`, `stderr.log` and `result.json`. The output directory also gets `summary.json` and `summary.md`.

## How the CLI is pointed at the local build

- The CLI is built with `turbo build --filter=@roo-code/cli` and run as `node apps/cli/dist/index.js`.
- `--extension <repo>/src/dist` selects the bundle built by `turbo bundle`. Without it the CLI reads
  `ROO_EXTENSION_PATH`, then falls back to the same monorepo directory.
- The CLI uses commander's `passThroughOptions`, so the prompt must come after every flag.
- `--print --output-format stream-json --ephemeral`, plus `--oneshot` for single-prompt cells. The config-edit cells use
  `--stdin-prompt-stream` instead, to keep one session open.
- Stream-json output disables the CLI's own approval prompts. MCP tool calls are auto-approved only if the server entry
  lists the tool in `alwaysAllow`, so the fixture configs do.
- Each cell runs in a fresh temp workspace holding only `.roo/mcp.json`, with a temp `HOME` so that no user settings are
  read.

## Why the preload exists

`createFileSystemWatcher` in `packages/vscode-shim` returns a watcher that never fires, so under the CLI the hub does not
see edits to `.roo/mcp.json` at all. `cli-watch-preload.cjs` replaces it, for MCP config files only, with one based on
`fs.watchFile`. The hub's own reaction to the change (debounce, diff, reconnect) runs unmodified. The connect and timeout
cells run without the preload.

## Why the e2e suite redirects one `require`

The extension test host loads the CJS build of `@roo-code/types`, which calls `require("ai-sdk-provider-poe/code")`.
`ai-sdk-provider-poe@2.0.18` exports that subpath under the `import` condition only, so every e2e suite used to fail to
start with `ERR_PACKAGE_PATH_NOT_EXPORTED`. `src/suite/resolve-poe-code.ts` points that one request at the package's
`dist/code.js`. It affects the test host's module loading only; the extension bundle and the CLI matrix do not use it.
It can be removed once the CJS build of `@roo-code/types` loads in plain Node.

## Why the e2e harness sets the provider configuration twice

`src/suite/index.ts` calls `api.setConfiguration` again once the sidebar is ready. With a single call, tasks run without
the OpenRouter key and every model request fails with `401 Missing Authentication header`. The cause is a startup race in
the extension: the code index manager, initialized in the background during activation, calls
`ContextProxy.refreshSecrets()`. A secret read that began before the key was stored completes afterwards and overwrites
the cached key with nothing, although secret storage still holds it. The second call happens after those reads are done.
The race itself is in `src/` and is not changed here.
