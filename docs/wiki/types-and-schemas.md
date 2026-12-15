---
module: types-and-schemas
globs: [packages/types/**, packages/ipc/**, schemas/**]
gate: true
generated_hashes:
  decisions: 4643a8bb416145d2
  edges: 33be52731c64222a
  global: 5393b6777e1ec8d6
generated_at: 2026-12-15T02:56:05.294Z
---

_No curated preamble yet. Run `/decision-wiki:curate <module>` to write one that tells the story of the decisions below._

<!-- BEGIN GENERATED: decisions -->
## Decisions

### [D-0002] The MCP client uses SDK v2 (@modelcontextprotocol/client) with versionNegotiation mode "auto", keeps SSE on the legacy handshake with a legacy prior, and uses Zod 4 through zod/v4 for MCP code only.

_Date: 2026-12-15T02:56:05.291Z · Modules: mcp, types-and-schemas, core-task · Session: 54a21b3e-0d01-4e0c-b057-ca89da986573_

**Rationale:** The 2026-07-28 protocol support lives in SDK v2, so the hub moves from @modelcontextprotocol/sdk 1.12.0 to @modelcontextprotocol/client 2.5.0. Versions are negotiated with versionNegotiation mode "auto": it probes with server/discover and falls back to initialize, so every server that connects today still connects. SSE configs connect with a prior of kind legacy, because HTTP+SSE predates 2026-07-28 and a probe would be pointless. Only the MCP code (McpHub.ts and packages/types/src/mcp.ts) moves to Zod 4, through the zod/v4 subpath of the installed zod 3.25.76, so the rest of the repo stays on Zod 3. The SDK itself gets Zod 4.2+ through parent-scoped pnpm overrides for @modelcontextprotocol/client and @modelcontextprotocol/core. The ClineProvider specs under src/core change only their SDK mocks.

**Alternatives:** (1) Stay on SDK v1: it cannot speak 2026-07-28. (2) Pin 2026-07-28: would drop every older server. (3) Probe SSE servers too: an extra request with no possible benefit. (4) Move the whole repo to Zod 4, or write a Zod adapter: unneeded, since no Zod schema crosses between the MCP code and Zod 3 code.

**Evidence:** pnpm why zod -r shows zod 4.6.7 only under @modelcontextprotocol client, core and server; everything else is 3.25.76. turbo lint, check-types and bundle pass; these are build checks only, and direct-use and end-to-end verification had not been run when this was recorded. Observed with the legacy fixture over Streamable HTTP: the rejected probe reaches transport.onerror before the initialize fallback succeeds, so the hub adds one entry to that server's error history although the server ends up connected.

**Reversal conditions:** Revisit SSE's legacy prior if a server offers 2026-07-28 over HTTP+SSE. Revisit zod/v4 when the repo moves to Zod 4. Revisit the onerror wiring if the error-history entry on legacy Streamable HTTP servers is judged a user-visible regression.
<!-- END GENERATED: decisions -->

<!-- BEGIN GENERATED: edges -->
## Edges

- [D-0002] shared with [[mcp]], [[core-task]]
<!-- END GENERATED: edges -->

<!-- BEGIN GENERATED: global -->
## Global decisions

_No global decisions recorded._
<!-- END GENERATED: global -->
