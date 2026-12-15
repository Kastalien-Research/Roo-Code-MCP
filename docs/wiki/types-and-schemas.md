---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: 176c1f2cc2b67a10
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:29:42.693Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client 2.5.0) with versionNegotiation "auto" so old servers fall back to initialize, keeps SSE on the legacy handshake (prior: legacy), and moves only MCP code to Zod 4 through zod/v4.

_Date: 2026-12-15T02:29:42.690Z · Modules: mcp, types-and-schemas, core-task · Session: 12ddd993-c054-4447-b09f-dcd2068559d2_

**Rationale:** The client must speak the stateless 2026-07-28 spec, which removes the initialize handshake, while every server that connects today keeps connecting. SDK v2 (@modelcontextprotocol/client 2.5.0) implements the new protocol; versionNegotiation "auto" probes with server/discover and falls back to initialize for older servers. HTTP+SSE predates 2026-07-28, so SSE connects with prior { kind: "legacy" } and is never probed. SDK v2 requires zod ^4.2.0, so MCP code imports zod/v4 (already shipped by zod 3.25.76) and only the SDK packages get Zod 4.2+ through parent-scoped pnpm overrides; there is no repo-wide Zod migration. The hub declares no client capabilities and registers no handlers, as before.
Two guards aim to keep behaviour unchanged: Streamable HTTP onerror is ignored while connecting, because a rejected probe on an older server would otherwise enter its error history; and the SSE fetch builds headers with new Headers(init.headers), because v2 passes a Headers instance that object spread drops. Both come from reading the SDK source.
The core-task module is listed only because two ClineProvider specs had their SDK mocks re-pointed; no behaviour in src/core changes.

**Alternatives:** Stay on SDK v1: it cannot speak 2026-07-28. Pin 2026-07-28 with no fallback: breaks existing servers. Probe SSE servers too: a wasted round trip on a pre-2026 transport. Move the whole repo to Zod 4: unrelated churn. Keep only the blanket zod override: resolves the SDK below its declared range.

**Evidence:** turbo check-types and turbo bundle exit 0; pnpm why zod -r shows Zod 4.6.7 only under @modelcontextprotocol client, core and server. Direct-use and e2e runs had not been done when this was recorded.

**Reversal conditions:** Old servers stop connecting through the auto fallback, SSE servers start speaking 2026-07-28, or the repo moves to Zod 4 as a whole.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
