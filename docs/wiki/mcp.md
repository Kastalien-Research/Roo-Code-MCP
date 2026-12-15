---
module: mcp
globs: [src/services/mcp/**]
gate: true
generated_hashes:
  decisions: 971acc873b955711
  edges: 82935630ddea85f5
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:16:59.227Z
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

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client) with auto version negotiation, keeps SSE on the legacy handshake, and uses Zod 4 through zod/v4 for MCP code only.

_Date: 2026-12-15T02:16:59.224Z · Modules: mcp, types-and-schemas · Session: 78fdfbf1-5d99-428c-9791-220e93a61362_

**Rationale:** SDK v1 (1.12.0) only speaks up to 2025-03-26 and always sends initialize, which 2026-07-28 removes; the 2026-07-28 support lives in SDK v2. versionNegotiation mode "auto" probes with server/discover and falls back to initialize, so every server that connects today still connects. HTTP+SSE predates 2026-07-28, so type "sse" connects with a legacy prior and sends no probe. The SDK needs zod ^4.2.0 while the repo pins 3.25.76: a parent-scoped pnpm override gives only the SDK packages Zod 4, and the hub config schemas and mcpExecutionStatusSchema import zod/v4, which 3.25.76 already ships. The scope is behaviour parity: no extensions, new primitives or new features.

**Alternatives:** Pin 2026-07-28 with no fallback: rejected, older servers would stop connecting.
Drop type "sse" configs: rejected, existing user configs must keep working.
Repo-wide Zod 4 migration: rejected, far larger than the MCP change requires.
Widen McpToolCallResponse with resource_link: rejected here, packages/types/src/mcp.ts only changes its zod import; McpHub.callTool casts instead and consumers skip the unknown type.

**Evidence:** check-types (10/10 tasks) and bundle (4/4) succeed; the @modelcontextprotocol v2 packages resolve zod 4.6.7 and src resolves 3.25.76 (mcp-evidence/after/pnpm-why-zod.txt).

**Reversal conditions:** Zod moves to v4 repo-wide (drop the scoped override and zod/v4 imports); HTTP+SSE support is removed; or the repo must surface resource_link content to the model.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[types-and-schemas]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
