---
generated_hashes:
    index: 48bc72f586f24f69
generated_at: 2026-12-10T14:03:57.096Z
---

# Decision wiki

One page per module. Each page carries a curated preamble followed by generated blocks from the ledger.

<!-- BEGIN GENERATED: index -->

## Modules

| Module                | Gate | Decisions | Globs                                                                                                                                              | Why                                                                                                     |
| --------------------- | ---- | --------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| [[core-task]]         | yes  | 0         | `src/core/**`                                                                                                                                      | Task loop, tools, prompts, context management and auto-approval: the agent behaviour lives here.        |
| [[api-providers]]     | no   | 0         | `src/api/**`                                                                                                                                       | Provider handlers and message/stream transforms; each provider quirk is a decision worth recording.     |
| [[mcp]]               | yes  | 1         | `src/services/mcp/**`                                                                                                                              | MCP hub and server lifecycle, a self-contained protocol integration with its own compatibility choices. |
| [[services]]          | no   | 0         | `src/services/**`                                                                                                                                  | Code index, checkpoints, tree-sitter, search, skills: supporting services with independent designs.     |
| [[extension-host]]    | no   | 0         | `src/extension.ts`, `src/extension/**`, `src/activate/**`, `src/integrations/**`, `src/shared/**`, `src/utils/**`, `src/i18n/**`, `src/workers/**` | VS Code activation, terminal/editor integrations and shared glue between host and webview.              |
| [[webview-ui]]        | no   | 0         | `webview-ui/**`                                                                                                                                    | React UI, including the SettingsView cachedState pattern from AGENTS.md.                                |
| [[types-and-schemas]] | yes  | 0         | `packages/types/**`, `packages/ipc/**`, `schemas/**`                                                                                               | Shared types, IPC contract and published schemas: the public surface other packages depend on.          |
| [[packages-and-apps]] | no   | 0         | `packages/core/**`, `packages/vscode-shim/**`, `packages/build/**`, `packages/config-*/**`, `apps/**`                                              | CLI, e2e, nightly build and supporting packages outside the main extension.                             |

Global decisions: 0. Decisions mapped to no configured module: 0. Total records: 1.

<!-- END GENERATED: index -->
