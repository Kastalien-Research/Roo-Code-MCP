---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: bae5a3cfee5e4f96
  edges: d3b8a42deddc9989
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:22:38.389Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses @modelcontextprotocol/client 2.5.0 with versionNegotiation "auto", keeps SSE on the legacy handshake, and takes Zod 4 through zod/v4 for MCP code only.

_Date: 2026-12-15T02:22:38.386Z · Modules: mcp, types-and-schemas · Session: 5460ba1d-a02e-4aea-81d6-f1d71f592c73_

**Rationale:** The 2026-07-28 spec removes the initialize handshake, and only SDK v2 speaks it. "auto" negotiation probes with server/discover and falls back to initialize, so servers that connect today still connect. HTTP+SSE is a pre-2026 transport by definition, so probing it is pointless and `{ kind: "legacy" }` skips the probe. SDK v2 needs zod >=4.2.0; parent-scoped overrides give it that while the rest of the repo stays on zod 3.25.76, whose zod/v4 subpath serves the MCP code without a repo-wide migration.

**Alternatives:** Stay on SDK 1.12.0: cannot speak 2026-07-28. Modern-only negotiation: pre-2026 servers would stop connecting. Repo-wide Zod 4 migration: far larger than the change needs. Hand-written adapter between Zod versions: unnecessary, because v2 no longer takes result schemas from the caller. Widening McpToolCallResponse for resource_link: a new content type is outside this migration, so the hub asserts the type and consumers skip unknown blocks.

**Evidence:** turbo check-types and bundle pass; https://www.npmjs.com/package/@modelcontextprotocol/client/v/2.5.0

**Reversal conditions:** The repo moves to Zod 4 as a whole, or support for pre-2026 MCP servers or the SSE transport is dropped.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
