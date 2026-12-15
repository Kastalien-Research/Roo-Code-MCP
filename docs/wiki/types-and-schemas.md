---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: 09d7af9d2a473208
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:15:13.347Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client 2.5.0) with auto protocol version negotiation and fallback to the old handshake, keeps SSE on the legacy handshake, and uses Zod 4 through zod/v4 for the MCP code only.

_Date: 2026-12-15T02:15:13.344Z · Modules: mcp, types-and-schemas, core-task · Session: a4905491-9f57-4b92-b1d4-7143d1d38fdf_

**Rationale:** Protocol revision 2026-07-28 removes the initialize handshake and is supported only by SDK v2 (@modelcontextprotocol/client 2.5.0). `versionNegotiation: { mode: "auto" }` probes with server/discover and falls back to initialize, so every server that connects today still connects. HTTP+SSE predates 2026-07-28, so SSE connects with `prior: { kind: "legacy" }` and sends no probe. SDK v2 needs zod ^4.2.0; only the MCP code moves to Zod 4, through the `zod/v4` subpath of the installed zod 3.25.76, with parent-scoped pnpm overrides giving the client and core packages Zod 4 while everything else stays on 3.25.76.

A pre-2026 Streamable HTTP server rejects the probe with HTTP 400, and the SDK forwards that to the hub's transport.onerror before falling back. The hub therefore clears errorHistory after a successful Streamable HTTP connect; a failed connect still records its error through the catch path.

v2 callTool can return resource_link content, which McpToolCallResponse does not model. The hub casts the result and leaves the shared type unchanged, and UseMcpToolTool renders unknown block types as empty text. The src/core changes are only the spec mocks for the new import paths.

**Alternatives:** (1) Require 2026-07-28 only: rejected, because existing servers would stop connecting. (2) Probe SSE servers too: rejected, because the transport is pre-2026 by definition. (3) Move the whole repo to Zod 4, or hand-write a schema adapter: rejected as unnecessary, since v2 verbs take no schema arguments and only plain objects cross between the hub and the SDK. (4) Add resource_link to McpToolCallResponse: rejected, because it adds a capability the client does not have today. (5) Ignore all onerror calls while connecting: rejected, because it also changes the history of a failed connect.

**Evidence:** turbo check-types exits 0 (10/10 tasks). Lockfile: @modelcontextprotocol/client and core resolve zod 4.6.7. A scratch script using the installed client against the fixtures showed legacy HTTP and SSE negotiating 2025-03-26, modern HTTP negotiating 2026-07-28, and onerror firing only for legacy HTTP. The CLI direct-use matrix and the VS Code e2e run were not part of this change session.

**Reversal conditions:** SSE configs are dropped or SSE servers start supporting server/discover; the SDK stops reporting a rejected probe through onerror (then drop the errorHistory reset); the repo moves to Zod 4 as a whole.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
