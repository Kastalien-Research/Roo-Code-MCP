---
module: mcp
globs: [src/services/mcp/**]
gate: true
generated_hashes:
  decisions: 63a09dfca49c7ae7
  edges: 0d33402213d3a2d0
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T01:58:23.758Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0001] src/services/mcp/CODEMAP.md is a documentation-only code map of McpHub.ts's reach (callers, dependencies, webview and tool-call round trips, second-order consumers, tests); it changes no runtime behaviour.

_Date: 2026-12-10T14:03:57.093Z · Modules: mcp · Session: bdc8546e-5525-4af1-af5a-4933d076a2d7_

**Rationale:** The user asked for a visual map with hyperlinks of everything McpHub.ts touches, stored next to the code it describes. Mermaid diagrams give the topology; link tables under each diagram carry the hyperlinks, using relative paths with #L line anchors.

**Alternatives:** (1) Mermaid click directives on the diagram nodes: rejected because relative-path click links are unreliable across GitHub and VS Code previewers. (2) Placing the map under docs/: rejected because the user named src/services/mcp/CODEMAP.md explicitly.

**Evidence:** All 242 relative links were checked by script to resolve to existing files and in-range lines at b867ec914 (v3.54.0). Mermaid rendering was not checked. The trace also found McpServerManager.notifyProviders has no callers.

**Reversal conditions:** Line anchors drift as the linked files change; regenerate or drop the anchors if they become misleading. Move the hyperlinks into the diagram nodes if a previewer the team relies on supports relative click links.

Files touched: `src/services/mcp/CODEMAP.md`

### [D-0002] McpHub uses @modelcontextprotocol/client 2.5.0 with auto version negotiation, keeps SSE on the legacy handshake, and moves only the MCP code to Zod 4 through zod/v4.

_Date: 2026-12-15T01:58:23.754Z · Modules: mcp, types-and-schemas, core-task · Session: a35b3e74-4eb5-45c4-a5e1-61dae9b8d0f6_

**Rationale:** SDK v1 1.12.0 tops out at protocol 2025-03-26 and always opens with `initialize`, which the 2026-07-28 spec removes. 2026-07-28 support lives in SDK v2, so McpHub uses @modelcontextprotocol/client 2.5.0 with `versionNegotiation: { mode: "auto" }`: it probes with `server/discover` and falls back to `initialize`, so every server that connects today still connects. `type: "sse"` configs keep working and connect with `{ prior: { kind: "legacy" } }`, because HTTP+SSE is a pre-2026 transport by definition and a probe would only cost a round trip. The goal is parity: no client capabilities, handlers or new primitives. The v2 package requires zod ^4.2.0, so two parent-scoped pnpm overrides (client, core) lift it above the blanket 3.25.76 pin, and only the MCP code (McpHub config schemas, mcpExecutionStatusSchema) imports `zod/v4`. The ClineProvider spec changes under src/core are mock re-pointing only.

**Alternatives:** Stay on SDK v1: cannot speak 2026-07-28. Pin modern only (`mode: { pin }`): breaks every pre-2026 server. Drop SSE: breaks existing configs. Move the whole repo to Zod 4, or write an adapter: far wider than the MCP change, and `zod/v4` in the installed 3.25.76 already covers it. Keep generic `client.request`: `callTool` is what mirrors `x-mcp-header` arguments into `Mcp-Param-*` headers.

**Evidence:** pnpm why zod@4.6.7 -r lists only @modelcontextprotocol/client and core; turbo check-types and bundle exit 0; the v2 client connected to fixtures/mcp/modern-server.mjs over stdio and HTTP in the modern era. Full end-to-end verification is not yet run.

**Reversal conditions:** SSE is removed from supported config types, the whole repo moves to Zod 4, or the SDK drops the pre-2026 fallback.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[types-and-schemas]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
