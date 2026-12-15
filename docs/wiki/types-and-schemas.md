---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: e9e8f2e3683b21e4
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T01:58:23.758Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] McpHub uses @modelcontextprotocol/client 2.5.0 with auto version negotiation, keeps SSE on the legacy handshake, and moves only the MCP code to Zod 4 through zod/v4.

_Date: 2026-12-15T01:58:23.754Z · Modules: mcp, types-and-schemas, core-task · Session: a35b3e74-4eb5-45c4-a5e1-61dae9b8d0f6_

**Rationale:** SDK v1 1.12.0 tops out at protocol 2025-03-26 and always opens with `initialize`, which the 2026-07-28 spec removes. 2026-07-28 support lives in SDK v2, so McpHub uses @modelcontextprotocol/client 2.5.0 with `versionNegotiation: { mode: "auto" }`: it probes with `server/discover` and falls back to `initialize`, so every server that connects today still connects. `type: "sse"` configs keep working and connect with `{ prior: { kind: "legacy" } }`, because HTTP+SSE is a pre-2026 transport by definition and a probe would only cost a round trip. The goal is parity: no client capabilities, handlers or new primitives. The v2 package requires zod ^4.2.0, so two parent-scoped pnpm overrides (client, core) lift it above the blanket 3.25.76 pin, and only the MCP code (McpHub config schemas, mcpExecutionStatusSchema) imports `zod/v4`. The ClineProvider spec changes under src/core are mock re-pointing only.

**Alternatives:** Stay on SDK v1: cannot speak 2026-07-28. Pin modern only (`mode: { pin }`): breaks every pre-2026 server. Drop SSE: breaks existing configs. Move the whole repo to Zod 4, or write an adapter: far wider than the MCP change, and `zod/v4` in the installed 3.25.76 already covers it. Keep generic `client.request`: `callTool` is what mirrors `x-mcp-header` arguments into `Mcp-Param-*` headers.

**Evidence:** pnpm why zod@4.6.7 -r lists only @modelcontextprotocol/client and core; turbo check-types and bundle exit 0; the v2 client connected to fixtures/mcp/modern-server.mjs over stdio and HTTP in the modern era. Full end-to-end verification is not yet run.

**Reversal conditions:** SSE is removed from supported config types, the whole repo moves to Zod 4, or the SDK drops the pre-2026 fallback.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
