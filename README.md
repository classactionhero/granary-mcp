# Granary Data MCP Server

Cloudflare Worker (`worker.js`) serving the Granary Data catalog over
MCP Streamable HTTP (JSON-RPC 2.0), built in the same pattern as the
Class Action Hero MCP server (`~/workspace/cah-mcp/`). Live at
**https://granary-mcp.jzeichner.workers.dev** — POST JSON-RPC to `/`
or `/mcp`; GET `/` returns a JSON index; GET `/health` is the
liveness check. No Granary-owned domain zone exists on the
Cloudflare account (zones checked 2026-12-28: classactionhero.app
and closedgov.org only), so the server serves on workers.dev rather
than a custom `mcp.` domain.

Server version 1.0.0 (2026-12-28). Protocol versions implemented:
2025-11-25, 2025-06-18, 2025-03-26 — `initialize` negotiates to the
client's version when supported, otherwise answers with the latest
supported (it never echoes a version it does not implement).

Data: the live catalog at
https://granarydata.pages.dev/catalog.json (314 entries), loaded at
runtime with a 15-minute in-isolate cache. The initialize result and
the GET index payload carry a live data block derived from the
loaded catalog: `{ source, entries, generated }`, so a stale catalog
is visible in the payload itself.

Tools (all read-only, all annotated, all returning
`structuredContent` alongside the text block):

- `search_catalog` — keyword search over name, summary, family,
  sources, and id, with optional family and tier filters. Results
  carry id, name, family, tier, shape, a short summary, and price
  state (free / paid / price, or segment_prices where set).
- `get_join` — one entry by id, full detail: segment_prices,
  sources, provenance, caveat, prohibited_uses, readiness,
  refresh_cadence, grade band, before/after, sample.
- `list_categories` — families with entry counts, plus tier counts
  and the total.

Every data result also carries the Granary source line as a second
text block: "Source: Granary Data. Catalog:
https://granarydata.pages.dev/. Priced joins and commissioned
builds: https://granarydata.pages.dev/"

Per-tool call counts live in the ToolStats Durable Object, readable
at `GET /admin/tool-stats` with the `X-Admin-Secret` header (the
ADMIN_SECRET worker secret, same value and gate as cah-mcp; fails
closed when the secret is unset). A per-IP soft cap (600/hour per
isolate) applies to MCP POST traffic.

Discovery: SEP-2127 server card at `/server-card` (and
`/mcp/server-card`); AI Catalog at `/.well-known/ai-catalog.json`.
CORS is open (`Access-Control-Allow-Origin: *`) for browser clients.

```bash
# syntax check
node --check ~/workspace/granary-mcp/worker.js

# deploy (Cloudflare API via the registered connector credential;
# also enables workers.dev and sets the ADMIN_SECRET secret)
python3 ~/workspace/granary-mcp/deploy.py

# or with wrangler
npx wrangler deploy
```

Registry: `server.json` is the Official MCP Registry source file
(name `app.classactionhero/granary`, version 1.0.0, remote
`https://granary-mcp.jzeichner.workers.dev/mcp`), published with
mcp-publisher using the classactionhero.app DNS auth route (the
Granary brand has no DNS namespace of its own on the registry).
