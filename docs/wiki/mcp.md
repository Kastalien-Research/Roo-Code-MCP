---
module: mcp
globs: [src/services/mcp/**]
gate: true
generated_hashes:
  decisions: 6064f6863d2d4035
  edges: 0d33402213d3a2d0
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:39:00.423Z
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

### [D-0002] The MCP client uses @modelcontextprotocol/client 2.5.0 (SDK v2) with "auto" version negotiation, keeps SSE on the legacy handshake, and uses Zod 4 through zod/v4 for MCP code only.

_Date: 2026-12-15T02:39:00.420Z · Modules: mcp, types-and-schemas, core-task · Session: b6d2eb98-3f8b-49af-834c-6e921ad33c63_

**Rationale:** SDK v2 is the line that speaks protocol 2026-07-28; "auto" negotiation probes with server/discover and falls back to initialize, so every server that connects today still connects. HTTP+SSE is a pre-2026 transport, so SSE connects with prior { kind: "legacy" } and is never probed. SDK v2 requires zod ^4.2.0; two parent-scoped pnpm overrides give it that to @modelcontextprotocol/client and /core only, and MCP code imports zod/v4 while the rest of the repo stays on zod 3. In core-task, only the ClineProvider spec mocks changed, to follow the new import specifiers. McpToolCallResponse gains a resource_link content variant because SDK v2 can return it.

**Alternatives:** (1) Stay on SDK 1.12.0: it cannot speak 2026-07-28. (2) Require 2026-07-28 with no fallback: servers that work today would stop working. (3) Probe SSE servers too: a wasted round trip on a transport that predates server/discover. (4) Move the whole repo to zod 4: far outside this change. (5) Cast the callTool result to McpToolCallResponse: hides a content type the client can now receive.

**Evidence:** pnpm why zod -r: only the SDK client and core resolve zod 4.6.7, all else 3.25.76. turbo check-types 10/10 and turbo bundle 4/4 pass on Node 20.19.2. Direct-use and e2e runs against 2026-07-28 and legacy fixture servers are the next verification phase.

**Reversal conditions:** Servers in use fail to connect under auto negotiation; the repo moves wholly to zod 4 (drop the scoped overrides and the zod/v4 subpath); SSE support is removed or SSE gains a 2026 form.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[types-and-schemas]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
