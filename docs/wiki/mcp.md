---
module: mcp
globs: [src/services/mcp/**]
gate: true
generated_hashes:
  decisions: 5716833d927c6157
  edges: 0d33402213d3a2d0
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T01:48:43.996Z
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

### [D-0002] The MCP hub uses SDK v2 (@modelcontextprotocol/client 2.5.0) with versionNegotiation "auto", keeps type "sse" servers on the legacy handshake (prior: {kind:"legacy"}), and moves MCP code only to Zod 4 through zod/v4.

_Date: 2026-12-15T01:48:43.993Z · Modules: mcp, types-and-schemas, core-task · Session: 668d7206-ac01-4071-b00e-dda034524118_

**Rationale:** The 2026-07-28 stateless protocol lives only in SDK v2. "auto" probes with server/discover and falls back to initialize, so every server that connects today can still connect. HTTP+SSE is a pre-2026 transport by definition, so probing it is pointless. zod@3.25.76 already ships Zod 4 at zod/v4, so no repo-wide Zod migration is needed; two parent-scoped pnpm overrides (client>zod and core>zod, ^4.2.0) give the SDK its declared Zod while everything else stays on 3.25.76.

**Alternatives:** Stay on SDK 1.12.0: cannot speak 2026-07-28. Require 2026-07-28: breaks existing servers. Probe SSE servers too: an extra request that cannot succeed. Migrate the whole repo to Zod 4: far larger change (the zod-v3-to-v4 codemod rewrote files well outside MCP and those edits were discarded). Add resource_link to McpToolCallResponse: left out to keep packages/types to the import change; the hub narrows the SDK result type instead.

**Evidence:** turbo check-types (10/10) and turbo bundle pass. pnpm why zod -r: only @modelcontextprotocol/client and core resolve zod 4.6.7. Direct client-to-fixture smoke test negotiated 2026-07-28 over stdio and Streamable HTTP and 2025-03-26 over legacy stdio and SSE; CLI and VS Code end-to-end verification were not part of this session.

**Reversal conditions:** Revisit if the repo moves to Zod 4 as a whole (drop the scoped overrides and the zod/v4 import path), if the SDK removes SSEClientTransport, or if the auto probe delays or breaks servers that connected under v1.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[types-and-schemas]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
