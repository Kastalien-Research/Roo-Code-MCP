---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: 133b854d00311d96
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:24:18.196Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client 2.5.0) with `auto` version negotiation, keeps SSE on the legacy initialize handshake, and moves only the MCP code to Zod 4 through `zod/v4`.

_Date: 2026-12-15T02:24:18.194Z · Modules: mcp, types-and-schemas, core-task · Session: b683f83a-0e01-4a20-84b6-cf5672618f65_

**Rationale:** The 2026-07-28 spec removes the initialize handshake, and SDK v1 (1.12.0, protocol 2025-03-26) cannot speak it. In @modelcontextprotocol/client 2.5.0, `versionNegotiation: { mode: "auto" }` probes with server/discover and falls back to initialize, so servers that connect today are meant to keep connecting. HTTP+SSE is a pre-2026 transport, so it is connected with `prior: { kind: "legacy" }` and never probed. The client requires zod ^4.2.0; scoped pnpm overrides give that to the MCP packages only, and the hub config schemas and mcpExecutionStatusSchema import `zod/v4` from the existing zod 3.25.76, so nothing else in the repo moves. No handlers, client capabilities or new primitives are added.

**Alternatives:** (1) Stay on SDK v1: cannot connect to 2026-07-28-only servers. (2) Require 2026-07-28 with no fallback: servers that connect today would stop connecting. (3) Probe SSE too: an extra request on a transport that predates the spec. (4) Migrate the whole repo to Zod 4, or hand-write a schema adapter: neither is needed for this change. (5) Add resource_link to McpToolCallResponse: left out to keep the types change to the import; McpHub.callTool asserts the type, and UseMcpToolTool skips block types it does not handle.

**Evidence:** turbo check-types: 10/10 tasks succeeded. pnpm-lock.yaml: zod 4.6.7 is a dependency of @modelcontextprotocol/{client,core,server} only. Direct-use and end-to-end verification against 2026-07-28 and legacy fixture servers had not been run when this was recorded.

**Reversal conditions:** A server that connects with the old client fails under auto negotiation; SSE servers need 2026-07-28; or the repo moves to Zod 4 as a whole, which makes the zod/v4 subpath and scoped overrides unnecessary.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
