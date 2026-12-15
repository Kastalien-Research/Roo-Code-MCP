---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: 83428dcd4b4b5bd5
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:32:22.461Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client 2.5.0) with auto version negotiation, keeps SSE on the legacy handshake, and uses Zod 4 through zod/v4 for MCP code only.

_Date: 2026-12-15T02:32:22.455Z · Modules: mcp, types-and-schemas, core-task · Session: 4c94ae51-b23a-4dad-90cb-fb2cd6f84e4e_

**Rationale:** The goal is to speak 2026-07-28 to servers that support it while every server that connects today still connects, with no new features or client capabilities. That protocol support is in SDK v2. `versionNegotiation: { mode: "auto" }` probes with server/discover and falls back to initialize. HTTP+SSE is a pre-2026 transport by definition, so SSE connects with `prior: { kind: "legacy" }` and sends no probe. SDK v2 declares zod ^4.2.0; zod 3.25.76 already ships Zod 4 at `zod/v4`, so only the MCP code changes its import and the rest of the repo stays on Zod 3. Parent-scoped pnpm overrides give @modelcontextprotocol/client and /core Zod 4 while the blanket 3.25.76 override still holds elsewhere. List calls use cacheMode "refresh" and reads use "bypass", so every fetch still reaches the server. tools/call goes through client.callTool, which mirrors x-mcp-header arguments into Mcp-Param-* headers. McpToolCallResponse gains the resource_link block because v2 results can carry it (the v1 1.12.0 result schema rejected it); the tool-result formatter already ignores block types it does not know. In src/core only the two ClineProvider specs changed, to mock the v2 specifiers.

**Alternatives:** (1) Stay on @modelcontextprotocol/sdk 1.12.0: it cannot speak 2026-07-28. (2) Move the whole repo to Zod 4: out of scope, and `zod/v4` covers the MCP code. (3) Let the blanket override force zod 3.25.76 on the SDK: below its declared floor. (4) Probe SSE servers too: pointless for a pre-2026 transport. (5) Cast the callTool result to the old type: hides that resource_link blocks now pass through. (6) Take the zod-v3-to-v4 codemod's z.string().url(msg) to z.url(msg) rewrite: not needed, and it changes which inputs get the custom message. (7) Add a third override for @modelcontextprotocol/server (e2e fixture only): not needed, the modern fixture served a v2 client as installed.

**Evidence:** turbo check-types: 10/10 tasks successful. pnpm why zod -r: only @modelcontextprotocol/client and /core resolve zod 4.6.7; all else 3.25.76. A smoke script outside the repo connected the v2 client over stdio to the modern fixture (era modern) and the legacy fixture (era legacy); list, call and read succeeded. The plan's direct-use matrix and VS Code e2e run were not run in this session.

**Reversal conditions:** Revisit SSE legacy pinning if servers offer 2026-07-28 over HTTP+SSE; drop the zod/v4 subpath and scoped overrides if the repo moves to Zod 4; revisit auto negotiation if the extra stdio probe process or probe timeout breaks servers that connect today.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
