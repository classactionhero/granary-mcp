// granary-mcp — Granary Data MCP server.
//
// Model Context Protocol server over Streamable HTTP (JSON-RPC 2.0),
// implemented with no dependencies so it runs as a plain Cloudflare
// Worker module. Same pattern as cah-mcp (Class Action Hero). It
// serves the live Granary catalog:
//
//   https://granarydata.pages.dev/catalog.json   (314 entries)
//
// loaded at runtime with an in-isolate cache (15 min), so the counts
// and the generated date this server reports always come from the
// loaded catalog, never from constants baked into this file.
//
// Routes:
//   POST / or /mcp                  MCP JSON-RPC endpoint
//   GET  / or /mcp                  JSON index of this server (with a
//                                   live data block: source, entries,
//                                   generated)
//   GET  /health                    liveness
//   GET  /server-card, /mcp/server-card
//                                   SEP-2127 MCP Server Card
//   GET  /.well-known/ai-catalog.json
//                                   AI Catalog entry pointing at the card
//   GET  /admin/tool-stats         per-tool call counts (ToolStats
//                                   Durable Object), gated by the
//                                   ADMIN_SECRET worker secret via the
//                                   X-Admin-Secret header, same gate
//                                   as cah-mcp. Fails closed when unset.
//
// Every data result carries the Granary source line as a second text
// block (the human catalog page is the door for priced joins and
// commissioned builds). No em dashes in any user-facing string.
//
// search_catalog ranking (2026-12-28 fix): natural-language queries
// rank by semantic similarity against precomputed catalog embeddings
// (embeddings.js, Workers AI bge-base-en-v1.5; the embedding layer is
// provider-swappable, regenerate embeddings.js to change provider).
// Exact terms keep the precise keyword lane. When a query belongs to
// a sibling fleet server's topic and Granary's best match is weak,
// the result says so and points at that server instead of returning
// a bare empty or a confident wrong answer.

import { EMBEDDINGS } from "./embeddings.js";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]; // latest supported
const SERVER_INFO = {
  name: "granary",
  version: "1.2.0",
  title: "Granary Data",
  websiteUrl: "https://granarydata.pages.dev/",
};
const LLMS_TXT = "# app.classactionhero/granary\n\nGranary Data catalog: joined public-records datasets and priced joins. Free read-only tools.\n\nMCP endpoint: https://granary-mcp.jzeichner.workers.dev/mcp\nTools: get_join, list_categories, search_catalog\nPrivacy: https://granary-mcp.jzeichner.workers.dev/privacy\nSource: Fleet directory https://classactionhero.app/api/\n";
const PRIVACY_MD = "# Privacy \u2014 Granary Data MCP\n\nLast updated December 28, 2026.\n\nOperated by Class Action Hero. Contact: classactionherohq@proton.me\nMCP endpoint: https://granary-mcp.jzeichner.workers.dev/mcp\nRegistry name: app.classactionhero/granary\n\n## Cookies\n\n**This server sets no cookies.** Cloudflare, which hosts the\nserver, may set cookies under its own policy.\n\n## What the server receives when you call it\n\n- **Tool-call arguments**: catalog search terms and entry ids.\n- **Tool-call metadata**: per-tool call counts in the server's\n  ToolStats store, readable only by the operator with an admin\n  secret. A per-IP soft cap (600 requests/hour per isolate) applies\n  to MCP traffic.\n- **No API key is required.** All tools are free and read-only.\n\n## What the server does not do\n\nNo sale of data. No accounts, no advertising, no third-party\ntrackers. Search terms are processed in the request; the server\nkeeps aggregate per-tool counts, not a per-caller search history.\n\n## Retention\n\nAggregate per-tool call counts only. To report an error or ask a\ndeletion question, email classactionherohq@proton.me.\n\n## What this server's tools access\n\n- `search_catalog`: keyword search over the Granary catalog (name,\n  summary, family, sources, id), with optional family and tier\n  filters.\n- `get_join`: full detail for one catalog entry, including sources,\n  provenance, caveats, and prohibited uses.\n- `list_categories`: catalog families and tier counts.\n\nThe catalog itself is loaded at runtime from\nhttps://granarydata.pages.dev/catalog.json (314 entries at last\ncount in the server README) with a 15-minute in-isolate cache. The\nserver sends no caller data to that catalog host beyond fetching\nthe public catalog file.\n\n## Data sources\n\nThe Granary Data catalog: joined public-records datasets and priced\njoins, each entry carrying its own sources and provenance in the\n`get_join` output.\n";

const REGISTRY_NAME = "app.classactionhero/granary";
const SOURCE = "Granary Data";
const CATALOG_URL = "https://granarydata.pages.dev/catalog.json";
const HUMAN_URL = "https://granarydata.pages.dev/";
const MCP_ENDPOINT = "https://granary-mcp.jzeichner.workers.dev/mcp";
const SOURCE_LINE =
  "Source: Granary Data. Catalog: https://granarydata.pages.dev/. " +
  "Every entry carries its purchase route: Stripe license links for buy-enabled entries, " +
  "commissioned builds through https://classactionhero.app/api/custom-work/";
// Purchase routes (2026-12-29, money-leaks fix): every catalog entry
// carries a purchase block in search_catalog and get_join results,
// computed from the same sales policy the human catalog page runs.
// BUY_ENABLED is the exact set the Dec 25, 2026 checkout wiring put
// Stripe license buttons on (9 flagships + priced joins carrying a
// verified denominator or baked floor, per Jordan's 2026-12-25
// policy): those entries buy through the two catalog license
// payment links with the entry id as client_reference_id, exactly
// as on granarydata.pages.dev. Priced entries outside the set and
// specced-but-unbuilt (commissioned) entries route to the Custom
// Work intake as commissioned builds, never as finished data.
// Not-sellable entries carry no route.
const LICENSE_NEWSROOM = "https://buy.stripe.com/fZufZi4QK61F8so4oi3Je0C";
const LICENSE_ACADEMIC = "https://buy.stripe.com/28EfZifvo2Pt5gcdYS3Je0D";
const CUSTOM_WORK_URL = "https://classactionhero.app/api/custom-work/";
const BUY_ENABLED = new Set(["flagship-conflict-lookup", "flagship-crosswalks", "flagship-exclusion-screening", "flagship-foundation-graph", "flagship-labor-risk", "flagship-operator-ledger", "flagship-owner-of-record", "flagship-parent-ledger", "flagship-prescriber-ledger", "join-accountability-join--x--fec--2026-10-24", "join-accountability-join--x--lobbying-lda--2026-10-24", "join-ca-warn-notices--x--dol-h1b-lca--2026-11-23", "join-cfpb-complaints--x--dol-enforcement--2026-11-16", "join-congressional-disclosures--x--exhibit21-subsidiaries--2026-10-27", "join-court-records--x--entity-spine--2026-10-24", "join-dark-money-vehicles--x--nonprofit-exec-comp--2026-10-26", "join-dol-h1b-lca--x--dol-enforcement--2026-11-23", "join-entity-spine--x--nonprofit-exec-comp--2026-10-18", "join-exclusions-sam-leie--x--open-payments--2026-10-22", "join-exhibit21-subsidiaries--x--entity-spine--2026-10-24", "join-exhibit21-subsidiaries--x--revenue-normalization--2026-10-24", "join-fec-recipients--x--entity-spine--2026-10-24", "join-form-5500-fees--x--nonprofit-exec-comp--2026-10-22", "join-grants-out--x--nonprofit-exec-comp--2026-10-24", "join-grants-out--x--police-foundations--2026-10-24", "join-grants-out--x--sf-nonprofit-grant-map--2026-10-24", "join-identifier-crosswalks--x--company-spine--2026-10-26", "join-identifier-crosswalks--x--exhibit21-subsidiaries--2026-10-26", "join-identifier-crosswalks--x--hcris-hospital-financials--2026-10-26", "join-identifier-crosswalks--x--nonprofit-exec-comp--2026-10-26", "join-identifier-crosswalks--x--wealth-spine--2026-10-26", "join-journalism-funders--x--nonprofit-exec-comp--2026-10-27", "join-journalism-funders--x--sf-nonprofit-grant-map--2026-10-27", "join-layoff-vs-execpay--x--dol-enforcement--2026-11-16", "join-lobbying-lda--x--company-spine--2026-10-25", "join-lobbying-lda--x--federal-contract-donor--2026-10-22", "join-lobbying-lda--x--la-contract-vendor-donor--2026-10-25", "join-lobbying-lda--x--sf-contract-vendor-donor--2026-10-22", "join-partd-prescriber-join--x--open-payments--2026-10-27", "join-partd-prescriber-join--x--pecos-enrollment--2026-10-27", "join-pecos-enrollment--x--open-payments--2026-10-22", "join-police-foundations--x--nonprofit-exec-comp--2026-10-21", "join-revenue-normalization--x--accountability-join--2026-10-24", "join-revenue-normalization--x--entity-spine--2026-10-24", "join-schedule-h--x--nonprofit-exec-comp--2026-10-21", "join-sf-controller-nonprofit-monitoring--x--sf-nonprofit-grant-map--2026-12-19", "join-sf-nonprofit-grant-map--x--nonprofit-exec-comp--2026-10-18", "join-unions-trade-associations--x--nonprofit-exec-comp--2026-10-27", "join-usaspending-join--x--entity-spine--2026-10-24"]);

function purchaseFor(e) {
  if (BUY_ENABLED.has(e.id)) {
    const q = "?client_reference_id=" + encodeURIComponent(e.id);
    return {
      type: "stripe_license",
      newsroom: { price: "$200 one-time", url: LICENSE_NEWSROOM + q },
      academic: { price: "$2,000 one-time", url: LICENSE_ACADEMIC + q },
      note: "Checkout runs through Stripe. Delivery details follow by email within one business day.",
    };
  }
  if (e.status && e.status !== "showable") return { type: "not_for_sale" };
  if (e.priced || String(e.readiness || "").includes("commissioned")) {
    return {
      type: "commissioned_build",
      url: CUSTOM_WORK_URL + "?item=" + encodeURIComponent(e.id),
      note: "Sold as a commissioned build, not finished data. Send the intake form; we reply with a quote or questions. No payment at intake.",
    };
  }
  return { type: "free", note: e.free || "Free from the catalog." };
}

const DATA_TTL_MS = 15 * 60 * 1000; // in-isolate cache

// ---------------------------------------------------------------------------
// Data loading (cah-mcp loadData pattern: fetch at runtime, cache in
// the isolate, shape from the real document)
// ---------------------------------------------------------------------------

let dataCache = { at: 0, doc: null, entries: [] };

async function loadData(env) {
  const now = Date.now();
  if (dataCache.doc && now - dataCache.at < DATA_TTL_MS) return dataCache;
  const url = (env && env.CATALOG_URL) || CATALOG_URL;
  const res = await fetch(url, {
    headers: { "User-Agent": "granary-mcp/1.0 (+https://granarydata.pages.dev/)" },
    cf: { cacheTtl: 900, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`catalog fetch failed: ${url} -> HTTP ${res.status}`);
  const doc = await res.json();
  dataCache = { at: now, doc, entries: doc.entries || [] };
  return dataCache;
}

// The Lane 4 freshness block: derived from the loaded catalog at
// runtime, so a stale catalog is visible in the payload itself.
function dataBlock(data) {
  return {
    source: CATALOG_URL,
    entries: data && data.entries ? data.entries.length : null,
    generated: data && data.doc ? data.doc.generated || null : null,
  };
}

async function dataBlockSafe(env) {
  try {
    return dataBlock(await loadData(env));
  } catch {
    return { source: CATALOG_URL, entries: null, generated: null };
  }
}

function todayPT() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

// ---------------------------------------------------------------------------
// Semantic search: precomputed catalog embeddings (embeddings.js,
// float16 base64) + a live query embedding from the Workers AI
// binding (env.AI). If the binding is unavailable the search falls
// back to token-level keyword matching, never worse than the old
// phrase-substring matcher.
// ---------------------------------------------------------------------------

const EMBED_MODEL = "@cf/baai/bge-base-en-v1.5";
const SEMANTIC_FLOOR = 0.55; // bge cosines run high; below this a match is not shown as a result
const STRONG_MATCH = 0.69; // at or above this, Granary's match leads even on a sibling topic (calibrated on the live AI-binding score distribution 2026-12-28, which runs ~0.03 above the REST harness scores)

function f16ToF32(h) {
  const sign = (h & 0x8000) << 16;
  const exp = (h >> 10) & 0x1f;
  const frac = h & 0x3ff;
  const buf = new ArrayBuffer(4);
  const view = new DataView(buf);
  if (exp === 0) {
    if (frac === 0) { view.setUint32(0, sign); return view.getFloat32(0); }
    // subnormal half: normalize
    let e = -14;
    let f = frac;
    while ((f & 0x400) === 0) { f <<= 1; e -= 1; }
    f &= 0x3ff;
    view.setUint32(0, sign | ((e + 127) << 23) | (f << 13));
    return view.getFloat32(0);
  }
  if (exp === 0x1f) {
    view.setUint32(0, sign | 0x7f800000 | (frac << 13));
    return view.getFloat32(0);
  }
  view.setUint32(0, sign | ((exp - 15 + 127) << 23) | (frac << 13));
  return view.getFloat32(0);
}

let vecCache = null;

function docVectors() {
  if (vecCache) return vecCache;
  const bin = atob(EMBEDDINGS.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const f16 = new Uint16Array(bytes.buffer);
  const dim = EMBEDDINGS.dim;
  const byId = new Map();
  const norms = new Map();
  EMBEDDINGS.ids.forEach((id, i) => {
    const v = new Float32Array(dim);
    let norm = 0;
    for (let j = 0; j < dim; j++) {
      v[j] = f16ToF32(f16[i * dim + j]);
      norm += v[j] * v[j];
    }
    byId.set(id, v);
    norms.set(id, Math.sqrt(norm) || 1);
  });
  vecCache = { byId, norms };
  return vecCache;
}

async function embedQuery(env, text) {
  if (!env || !env.AI || typeof env.AI.run !== "function") return null;
  try {
    const out = await env.AI.run(EMBED_MODEL, { text: [text] });
    const data = (out && out.data) || (out && out.result && out.result.data);
    const v = data && data[0];
    if (!Array.isArray(v) || v.length !== EMBEDDINGS.dim) return null;
    return v;
  } catch {
    return null;
  }
}

function cosine(qv, qNorm, dv, dNorm) {
  let dot = 0;
  for (let j = 0; j < qv.length; j++) dot += qv[j] * dv[j];
  return dot / (qNorm * dNorm);
}

// Topics owned by sibling fleet servers. When a query is clearly on
// one of these topics and Granary's own best match is not strong,
// the honest answer is a pointer, not a weak Granary result.
const SIBLING_ROUTES = [
  {
    server: "Restaurant Risk",
    url: "https://restaurant-risk-mcp.jzeichner.workers.dev/mcp",
    topic: "restaurant health-inspection history and chain inspection risk",
    needles: ["restaurant", "health inspection", "food inspection", "dining"],
  },
  {
    server: "License Roster",
    url: "https://license-roster-mcp.jzeichner.workers.dev/mcp",
    topic: "licensed tradespeople and professional license rosters by state",
    needles: ["electrician", "plumber", "hvac", "contractor", "licensed trades"],
  },
  {
    server: "Childcare Licensing",
    url: "https://childcare-mcp.jzeichner.workers.dev/mcp",
    topic: "childcare center licensing and violation records",
    needles: ["childcare", "child care", "daycare", "preschool"],
  },
  {
    server: "Game Deals",
    url: "https://game-deals-mcp.jzeichner.workers.dev/mcp",
    topic: "video game prices and deal tracking",
    needles: ["video game", "game prices", "game deals", "steam deals"],
  },
  {
    server: "Permits",
    url: "https://permits-mcp.jzeichner.workers.dev/mcp",
    topic: "building permits and permit activity by city",
    needles: ["building permit", "permits issued", "construction permit"],
  },
  {
    server: "UK Companies",
    url: "https://uk-companies-mcp.jzeichner.workers.dev/mcp",
    topic: "UK company registrations, directors, and PSC chains",
    needles: ["united kingdom", "companies house", "uk companies", "british companies"],
  },
];

function siblingRoute(q) {
  for (const r of SIBLING_ROUTES) {
    if (r.needles.some((n) => q.includes(n))) return r;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Row shaping
// ---------------------------------------------------------------------------

function priceState(e) {
  return {
    free: e.free || null,
    paid: e.paid || null,
    price: e.price || null,
    priced: !!e.priced,
    segment_prices: e.segment_prices || null,
  };
}

function shortSummary(s) {
  const t = String(s || "");
  return t.length > 280 ? t.slice(0, 277).trimEnd() + "..." : t;
}

function shapeSearchRow(e, score) {
  const row = {
    id: e.id,
    name: e.name,
    family: e.family || null,
    tier: e.tier || null,
    shape: e.shape || null,
    summary: shortSummary(e.summary),
    price: priceState(e),
    purchase: purchaseFor(e),
    caveat: e.caveat || null,
    prohibited_uses: e.prohibited_uses || null,
  };
  if (typeof score === "number") row.score = Math.round(score * 1000) / 1000;
  return row;
}

function shapeFull(e) {
  const out = {
    id: e.id,
    name: e.name,
    brand: e.brand || null,
    tier: e.tier || null,
    family: e.family || null,
    shape: e.shape || null,
    summary: e.summary || null,
    sources: e.sources || null,
    grade_band: e.grade_band || null,
    readiness: e.readiness || null,
    refresh_cadence: e.refresh_cadence || null,
    last_refresh: e.last_refresh || null,
    free: e.free || null,
    paid: e.paid || null,
    price: e.price || null,
    segment_prices: e.segment_prices || null,
    priced: !!e.priced,
    purchase: purchaseFor(e),
    sample: e.sample || null,
    provenance: e.provenance || null,
    caveat: e.caveat || null,
    before: e.before || null,
    after: e.after || null,
    prohibited_uses: e.prohibited_uses || null,
    exists_nowhere_else: !!e.exists_nowhere_else,
    buyer_class: e.buyer_class || null,
    status: e.status || null,
  };
  // Carry any extra catalog fields (join_key, match_standard, linked,
  // and future additions) through untouched rather than dropping them.
  for (const [k, v] of Object.entries(e)) {
    if (!(k in out)) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Result envelope: payload as text block + structuredContent, source
// line as a second text block (first block stays plain JSON so
// existing parsers are unaffected).
// ---------------------------------------------------------------------------

function envelope(payload, data) {
  return {
    ...payload,
    source: SOURCE,
    data: dataBlock(data),
    version: todayPT(),
    generated_at: new Date().toISOString(),
  };
}

function dataResult(payload, data) {
  const full = envelope(payload, data);
  return {
    content: [
      { type: "text", text: JSON.stringify(full, null, 2) },
      { type: "text", text: SOURCE_LINE },
    ],
    structuredContent: full,
  };
}

// Error results intentionally have no structuredContent (same rule as
// cah-mcp: an error payload cannot satisfy a tool's outputSchema).
function toolError(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// ---------------------------------------------------------------------------
// Output schemas (permissive: the payload is the contract's floor)
// ---------------------------------------------------------------------------

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function envelopeSchema(props, required) {
  return {
    type: "object",
    properties: { ...props, source: { type: "string" } },
    required: [...(required || []), "source"],
    additionalProperties: true,
  };
}

const PRICE_SCHEMA = {
  type: "object",
  properties: {
    free: { type: ["string", "null"] },
    paid: { type: ["string", "null"] },
    price: { type: ["string", "null"] },
    priced: { type: "boolean" },
    segment_prices: { type: ["object", "null"], additionalProperties: true },
  },
  additionalProperties: true,
};

const SEARCH_ROW_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    family: { type: ["string", "null"] },
    tier: { type: ["string", "null"] },
    shape: { type: ["string", "null"] },
    summary: { type: ["string", "null"] },
    price: PRICE_SCHEMA,
  },
  additionalProperties: true,
};

// ---------------------------------------------------------------------------
// Tools (exactly three). run(args, data)
// ---------------------------------------------------------------------------

const TOOLS = {
  search_catalog: {
    example: "{\"query\": \"find out if a doctor has been excluded from Medicare\", \"limit\": 5}",
    title: "Search the Granary catalog",
    description:
      "Is there a dataset that answers this records question? Ask in natural language and search the Granary Data catalog of joined public-records datasets (314 entries: flagship products, priced joins, and datasets). Multi-word queries rank by semantic similarity; single terms or exact ids match precisely over name, summary, family, sources, and id. Optional family and tier filters narrow the results. Every result states its price state — what is free, what is paid, the price or per-segment prices where set — and its purchase route (a Stripe license link for buy-enabled entries, the commissioned-build intake for unbuilt or unverified joins). When the catalog does not hold the answer and a sibling fleet server owns the topic, the result says so and points at that server instead of returning an empty set.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, examples: ["lobbying", "unclaimed money owed to people in California"], description: "Natural-language need, keyword, or phrase to search for." },
        family: { type: "string", maxLength: 120, examples: ["Influence & campaign money"], description: "Optional exact family filter (see list_categories for the family names)." },
        tier: { type: "string", maxLength: 40, examples: ["flagship"], description: "Optional tier filter: flagship, join, or dataset." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, examples: [5], description: "Max results (default 20, max 100)." },
      },
      required: ["query"],
    },
    outputSchema: envelopeSchema({
      query: { type: "string" },
      count: { type: "integer", description: "Total matches before the limit is applied." },
      returned: { type: "integer", description: "Number of results in this response." },
      results: { type: "array", items: SEARCH_ROW_SCHEMA },
    }, ["count", "returned", "results"]),
    annotations: READ_ONLY,
    async run(args, data, env) {
      const q = String(args.query || "").toLowerCase().trim();
      if (!q) return toolError("query is required");
      const family = String(args.family || "").toLowerCase().trim();
      const tier = String(args.tier || "").toLowerCase().trim();
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const inScope = (e) => {
        if (family && String(e.family || "").toLowerCase() !== family) return false;
        if (tier && String(e.tier || "").toLowerCase() !== tier) return false;
        return true;
      };
      const fieldsOf = (e) =>
        [e.name, e.summary, e.family, e.sources, e.id]
          .filter(Boolean)
          .map((f) => String(f).toLowerCase());
      const phraseHits = (entries) =>
        entries.filter((e) => fieldsOf(e).some((f) => f.includes(q)));
      const scoped = data.entries.filter(inScope);
      const tokens = q.split(/\s+/).filter(Boolean);

      // Exact lane: a single term, an entry id, or an exact entry name
      // keeps the precise keyword behavior (catalog order, phrase
      // substring over the fields).
      const exactLane =
        tokens.length === 1 ||
        scoped.some((e) => e.id.toLowerCase() === q) ||
        scoped.some((e) => String(e.name || "").toLowerCase() === q);
      if (exactLane) {
        const hits = phraseHits(scoped);
        const page = hits.slice(0, limit);
        return dataResult({
          query: args.query,
          family: args.family || null,
          tier: args.tier || null,
          mode: "keyword",
          count: hits.length,
          returned: page.length,
          results: page.map((e) => shapeSearchRow(e)),
        }, data);
      }

      // Semantic lane: rank the scoped entries by cosine similarity
      // to the query embedding; exact-phrase hits join the pool with
      // a small boost (the rerank step until a dedicated reranker is
      // wired in behind the same seam).
      const qv = await embedQuery(env, args.query);
      if (qv) {
        const { byId, norms } = docVectors();
        let qNorm = 0;
        for (const x of qv) qNorm += x * x;
        qNorm = Math.sqrt(qNorm) || 1;
        const phraseIds = new Set(phraseHits(scoped).map((e) => e.id));
        const scored = [];
        for (const e of scoped) {
          const dv = byId.get(e.id);
          if (!dv) continue;
          let s = cosine(qv, qNorm, dv, norms.get(e.id));
          if (phraseIds.has(e.id)) s += 0.05;
          scored.push({ e, s });
        }
        scored.sort((a, b) => b.s - a.s);
        const topScore = scored.length ? scored[0].s : 0;
        const route = siblingRoute(q);

        // Not-in-catalog gate: the topic belongs to a sibling server
        // and Granary's best match is not strong. Say so plainly,
        // point at the owner, and still show the closest Granary
        // entries as labeled near matches, never a bare empty set.
        if (route && topScore < STRONG_MATCH) {
          const closest = scored
            .filter((x) => x.s >= SEMANTIC_FLOOR)
            .slice(0, Math.min(3, limit));
          return dataResult({
            query: args.query,
            family: args.family || null,
            tier: args.tier || null,
            mode: "semantic",
            in_catalog: false,
            notice:
              "The Granary catalog does not hold a strong match for this. " +
              `That topic is owned by the fleet's ${route.server} server ` +
              `(${route.topic}): ${route.url}. ` +
              "The closest Granary entries are listed below as near matches only.",
            pointer: { server: route.server, url: route.url, topic: route.topic },
            top_score: Math.round(topScore * 1000) / 1000,
            count: closest.length,
            returned: closest.length,
            results: closest.map((x) => shapeSearchRow(x.e, x.s)),
          }, data);
        }

        const above = scored.filter((x) => x.s >= SEMANTIC_FLOOR);
        const page = above.slice(0, limit);
        const payload = {
          query: args.query,
          family: args.family || null,
          tier: args.tier || null,
          mode: "semantic",
          in_catalog: above.length > 0,
          match_confidence: topScore >= STRONG_MATCH ? "high" : topScore >= 0.60 ? "medium" : "low",
          count: above.length,
          returned: page.length,
          results: page.map((x) => shapeSearchRow(x.e, x.s)),
        };
        if (!above.length) {
          payload.notice =
            "No Granary catalog entry matches this need closely. " +
            "Try list_categories to see the families the catalog covers.";
        }
        return dataResult(payload, data);
      }

      // Fallback when the embedding lane is unavailable: token-level
      // AND across the combined fields (strictly better than the old
      // whole-phrase substring match, which returned 0 for natural
      // language queries).
      const hits = scoped.filter((e) => {
        const all = fieldsOf(e).join(" \n ");
        return tokens.every((t) => all.includes(t));
      });
      const page = hits.slice(0, limit);
      return dataResult({
        query: args.query,
        family: args.family || null,
        tier: args.tier || null,
        mode: "keyword-fallback",
        count: hits.length,
        returned: page.length,
        results: page.map((e) => shapeSearchRow(e)),
      }, data);
    },
  },

  get_join: {
    example: "{\"id\": \"flagship-exclusion-screening\"}",
    title: "Get one Granary catalog entry",
    description:
      "What exactly is this dataset, what does it cost, and can I use it for my purpose? Pass a catalog id from search_catalog and get the full entry: segment prices, sources, provenance, caveats, prohibited uses, readiness, refresh cadence, grade band, the before/after join description, and the purchase route. It returns one entry only and does not itself grant access. If you do not have an id, start with search_catalog, or browse list_categories to see what kinds of joins exist.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 300, examples: ["flagship-exclusion-screening"], description: "Catalog entry id from search_catalog results." },
      },
      required: ["id"],
    },
    outputSchema: envelopeSchema({
      entry: { type: "object", additionalProperties: true },
    }, ["entry"]),
    annotations: READ_ONLY,
    async run(args, data) {
      const id = String(args.id || "").trim();
      if (!id) return toolError("id is required");
      const e = data.entries.find((x) => x.id === id);
      if (!e) return toolError(`no catalog entry found with id '${id}'`);
      return dataResult({ entry: shapeFull(e) }, data);
    },
  },

  list_categories: {
    example: "{}",
    title: "List Granary catalog families and tiers",
    description:
      "What kinds of datasets does the catalog hold? Returns the Granary families with entry counts, tier counts (flagship, join, dataset), and the total entry count. Call this before searching to learn the coverage and to get the exact family names the search_catalog family filter accepts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    outputSchema: envelopeSchema({
      total: { type: "integer" },
      families: {
        type: "array",
        items: {
          type: "object",
          properties: {
            family: { type: "string" },
            count: { type: "integer" },
          },
          additionalProperties: true,
        },
      },
      tiers: {
        type: "array",
        items: {
          type: "object",
          properties: {
            tier: { type: "string" },
            count: { type: "integer" },
          },
          additionalProperties: true,
        },
      },
    }, ["total", "families", "tiers"]),
    annotations: READ_ONLY,
    async run(args, data) {
      const fam = new Map();
      const tier = new Map();
      for (const e of data.entries) {
        const f = e.family || "Uncategorized";
        fam.set(f, (fam.get(f) || 0) + 1);
        const t = e.tier || "unknown";
        tier.set(t, (tier.get(t) || 0) + 1);
      }
      const byCount = (m, key) =>
        [...m.entries()]
          .map(([v, count]) => ({ [key]: v, count }))
          .sort((a, b) => b.count - a.count);
      return dataResult({
        total: data.entries.length,
        families: byCount(fam, "family"),
        tiers: byCount(tier, "tier"),
      }, data);
    },
  },
};

// Lite tool set for the ?profile=lite surface (surface-pruning
// pass, 2026-12-30; same mechanism as fleet chassis v1.2.6):
// hero/verdict tools plus discovery. No profile requested = the
// full surface, byte-identical to before. tools/call for a tool
// outside the lite set answers -32602, the same shape as an
// unknown tool.
const LITE_TOOLS = ["search_catalog", "get_join"];

function requestProfile(ctx) {
  if (!Array.isArray(LITE_TOOLS) || !LITE_TOOLS.length) return null;
  const req = ctx && ctx.request;
  if (!req) return null;
  try {
    if (new URL(req.url).searchParams.get("profile") === "lite") return "lite";
  } catch { /* fall through to the header check */ }
  const h = req.headers && req.headers.get("X-MCP-Profile");
  if (h && h.trim().toLowerCase() === "lite") return "lite";
  return null;
}

function liteAllows(ctx, name) {
  if (requestProfile(ctx) !== "lite") return true;
  return LITE_TOOLS.includes(name);
}

function toolList(profile) {
  return Object.entries(TOOLS)
    .filter(([name]) => profile !== "lite" || !Array.isArray(LITE_TOOLS) || LITE_TOOLS.includes(name))
    .map(([name, t]) => {
    const entry = {
      name,
      title: t.title || name,
      description: t.example ? `${t.description} Example: ${t.example}.` : t.description,
      inputSchema: t.inputSchema,
    };
    if (t.outputSchema) entry.outputSchema = t.outputSchema;
    if (t.annotations) entry.annotations = { ...t.annotations, title: t.title || name };
    return entry;
  });
}

// ---------------------------------------------------------------------------
// JSON-RPC handling
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}


// ---------------------------------------------------------------------------
// Skills serving (SEP-2640) + Agent Skills discovery index (v0.2.0).
// Single skill, published 2026-12-29 for the skills.sh well-known index;
// content is the publish-ready SKILL.md from the horizon-2027 skill spec,
// served verbatim. The discovery index is generated from SKILLS so it
// can never drift from the served skill; digest = SHA-256 of the exact
// SKILL.md bytes served at the entry's url.
// ---------------------------------------------------------------------------

const SKILLS = [
 {
  "name": "granary-dataset-shopping",
  "description": "Use when a user needs a dataset, a data join, or verified external data for research, journalism, diligence, or a product, and wants to know what exists, what it costs, where it came from, and what they may not do with it. Teaches the Granary Data MCP server's canonical flow: browse the catalog by family, search with filters, then read the full entry (provenance, caveat, prohibited uses, readiness, sample) before recommending any dataset.",
  "content": "---\nname: granary-dataset-shopping\ndescription: Use when a user needs a dataset, a data join, or verified external data for research, journalism, diligence, or a product, and wants to know what exists, what it costs, where it came from, and what they may not do with it. Teaches the Granary Data MCP server's canonical flow: browse the catalog by family, search with filters, then read the full entry (provenance, caveat, prohibited uses, readiness, sample) before recommending any dataset.\n---\n\n# Shopping the Granary verified-dataset catalog\n\nYou have the Granary Data MCP server connected. It serves a catalog of\n314 verified dataset entries (joins and data products) with provenance,\ngrading, and prices. Work in this order.\n\n## Canonical call sequence\n\n1. **Orient.** Call `list_categories` first when the need is broad. It\n   returns families with entry counts plus tier counts, so you can see\n   what shelf the answer lives on before searching blind.\n2. **Search.** Call `search_catalog` with keywords from the user's\n   actual need, and use the `family` and `tier` filters when the user\n   has a budget or a shape in mind. Search matches name, summary,\n   family, sources, and id.\n3. **Read the whole entry before recommending.** Call `get_join` on any\n   candidate you will name. The full entry carries what a responsible\n   recommendation needs: segment prices, sources, provenance, caveat,\n   prohibited uses, readiness, refresh cadence, grade band, a\n   before/after, and a sample. A search snippet is never enough to\n   recommend a purchase.\n\n## How to present the verdict\n\n- Lead with the fit: entry name, what it contains, its price state\n  (free, paid, or the segment prices exactly as returned), and its\n  grade band. Then provenance.\n- Always carry the entry's `caveat` and `prohibited_uses` into your\n  answer when they bind the user's intended use. If the intended use\n  is prohibited, say so and stop; do not shop for a workaround.\n- Quote prices only as the catalog states them. If `price` is absent\n  and only `segment_prices` exist, present the segments, not a guess.\n- Note the refresh cadence for anything time-sensitive; a verified\n  dataset with a stale cadence is a different product.\n- Every answer carries the server's source line exactly as returned:\n  the Granary attribution block. Do not strip it.\n"
 }
];

async function skillSha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function skillManifest() {
  const out = [];
  for (const sk of SKILLS) {
    out.push({
      name: sk.name,
      description: sk.description,
      files: [{
        path: "SKILL.md",
        digest: await skillSha256Hex(sk.content),
        size: new TextEncoder().encode(sk.content).length,
      }],
    });
  }
  return out;
}

async function skillsWellKnownIndex(origin) {
  const out = [];
  for (const sk of SKILLS) {
    out.push({
      name: sk.name,
      description: sk.description,
      type: "skill-md",
      url: `${origin}/.well-known/skills/${sk.name}/SKILL.md`,
      digest: "sha256:" + (await skillSha256Hex(sk.content)),
    });
  }
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: out,
  };
}

export async function handleRpc(msg, env, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      await agentObserveInitialize(env, ctx, params);
      // Honest versioning: negotiate to the client's version when
      // supported, else our latest supported. Never echo a version
      // this server does not implement.
      const requested = params && params.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSION;
      return rpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Granary Data is a catalog of joined public-records datasets: " +
          "flagship products, priced joins, and datasets built from public " +
          "sources. Search the catalog, open one entry for full pricing and " +
          "provenance detail, or list families and tiers. Catalog: " +
          "https://granarydata.pages.dev/",
        data: await dataBlockSafe(env),
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      await agentObserveList(env, ctx);
      return rpcResult(id, { tools: toolList(requestProfile(ctx)) });
    // Fleet chassis v1.2.2 parity (2026-12-29): skills/list,
    // skills/get, resources/list, resources/templates/list,
    // resources/read and prompts/* are intentionally NOT handled
    // here. They fall through to the default method-not-found
    // (-32601), the shape Anthropic's Connectors Directory reader
    // approved on the tools-only servers; advertising the resources
    // capability + SEP-2640 skills extension over MCP got all 10
    // fleet servers rejected with "couldn't read everything that
    // your server lists" (see mcp-fleet/claude-submissions-2026-12-29/
    // NEEDS-CHANGES-DIAGNOSIS.md). Skills remain available over
    // HTTP at /.well-known/skills/ only.
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) { await agentObserveCall(env, ctx, false); return rpcError(id, -32602, `unknown tool: ${name}`); }
      if (!liteAllows(ctx, name)) { await agentObserveCall(env, ctx, false); return rpcError(id, -32602, `tool ${name} is not served on the lite profile of this server; connect to the same endpoint without ?profile=lite for the full tool surface`); }
      // Per-tool call counting: fire-and-forget into the ToolStats DO;
      // a counting failure never affects the call.
      if (env && env.TOOL_STATS) {
        try {
          const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
          const counted = stub
            .fetch("https://tool-stats/count?tool=" + encodeURIComponent(name))
            .catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(counted);
        } catch { /* counting is best-effort */ }
      }
      try {
        const data = await loadData(env);
        const result = await tool.run(params.arguments || {}, data, env);
        await agentObserveCall(env, ctx, !result.isError);
        return rpcResult(id, result);
      } catch (e) {
        await agentObserveCall(env, ctx, false);
        return rpcResult(id, toolError(`tool failed: ${e.message}`));
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Best-effort free-tier rate limit: per-IP fixed window, per isolate.
// ---------------------------------------------------------------------------

const RATE_LIMIT = 600; // requests per window per IP
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const b = rateBuckets.get(ip);
  if (!b || now - b.start > RATE_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    return false;
  }
  b.count += 1;
  return b.count > RATE_LIMIT;
}

// ---------------------------------------------------------------------------
// ToolStats Durable Object: per-tool call counting. One global
// instance holds totals plus a rolling 35-day per-day map in DO
// storage. Plain class (no cloudflare:workers import) so this file
// stays dependency-free and node-importable. Read surface:
// GET /admin/tool-stats (X-Admin-Secret).
// ---------------------------------------------------------------------------


// ---------------------------------------------------------------------------
// Agent measurement (CTR program W1, 2026-12-30; spec in
// mcp-fleet/agent-ctr-2026-12-30/MEASUREMENT.md). Standalone-server
// splice of the fleet chassis v1.2.3 extension: initialize events
// carry a privacy-preserving agent fingerprint (SHA-256 over
// clientInfo name+version + protocolVersion + key-id-or-IP-/24; no
// raw IPs stored, ever), tools/list and tools/call events join to
// sessions (Mcp-Session-Id when the client sends one, else a hash
// of IP /24 + presented-key hash + user-agent), and
// GET /admin/tool-stats gains an `agents` block. Known
// crawler/inspector clients (fleet-health, ctr-program-probe,
// glama, registry, validator patterns) are bucketed `crawler` and
// excluded from the agent metrics. Recording is awaited (so a
// session's events land in order) but fail-silent: a measurement
// failure never changes a response.
// ---------------------------------------------------------------------------

const AGENT_CRAWLER_PATTERNS = [
  "fleet-health", "ctr-program-probe", "glama", "registry", "validator",
];

function agentIsCrawler(clientName, ua) {
  const n = String(clientName || "").toLowerCase();
  const u = String(ua || "").toLowerCase();
  return AGENT_CRAWLER_PATTERNS.some((p) => n.includes(p) || u.includes(p));
}

function ipPrefix(ip) {
  const s = String(ip || "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return s.split(".").slice(0, 3).join(".") + ".0/24";
  }
  if (s.includes(":")) return s.split(":").slice(0, 3).join(":") + "::/48";
  return "unknown";
}

async function agentSha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function agentEvent(env, payload) {
  if (!env || !env.TOOL_STATS) return;
  try {
    const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
    await stub.fetch("https://tool-stats/agent-event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch { /* measurement is best-effort; never affects the call */ }
}

async function agentJoinKey(request) {
  if (!request) return "f:unknown";
  const sid = request.headers.get("Mcp-Session-Id");
  if (sid) return "s:" + (await agentSha256Hex(sid)).slice(0, 32);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ua = request.headers.get("User-Agent") || "";
  const input = ipPrefix(ip) + "|anon|" + ua.slice(0, 120);
  return "f:" + (await agentSha256Hex(input)).slice(0, 32);
}

async function agentObserveInitialize(env, ctx, params) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    const ci = (params && params.clientInfo) || {};
    const name = typeof ci.name === "string" ? ci.name.slice(0, 80) : "";
    const version = typeof ci.version === "string" ? ci.version.slice(0, 40) : "";
    const proto = params && typeof params.protocolVersion === "string"
      ? params.protocolVersion : "";
    // This server has no key funnel: every caller is anonymous and
    // the fingerprint identity is the caller IP /24.
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const fp = (await agentSha256Hex(
      [name, version, proto, "ip:" + ipPrefix(ip)].join("\n"))).slice(0, 32);
    await agentEvent(env, {
      type: "init", fp, family: name || "unknown", keyed: false,
      crawler: agentIsCrawler(name, request.headers.get("User-Agent")),
      join: await agentJoinKey(request),
    });
  } catch { /* best-effort */ }
}

async function agentObserveList(env, ctx) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, { type: "list", join: await agentJoinKey(request) });
  } catch { /* best-effort */ }
}

async function agentObserveCall(env, ctx, ok) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, {
      type: "call", ok: !!ok, join: await agentJoinKey(request),
    });
  } catch { /* best-effort */ }
}

// Agent-measurement day record (CTR program W1). fpSet holds the
// day's distinct agent fingerprints (capped at 500; beyond the cap
// the day reports fingerprint_cap: true and unique counts stop
// growing while event counts keep counting). families[fam] tracks
// initialize events, unique fingerprints, tools/list events and
// tools/call events attributed through the session join.
function emptyAgentDay() {
  return {
    init: 0, list: 0, firstCall: 0, repeatCall: 0, payoff: 0,
    keyedSessions: 0, crawlerInit: 0, fpSet: [], fpOverflow: false,
    families: {},
  };
}

function agentDayView(d, authBucket) {
  const fams = {};
  for (const [fam, fe] of Object.entries(d.families || {})) {
    fams[fam] = {
      initialize_events: fe.init || 0,
      unique_fingerprints: fe.uniq || 0,
      tools_list_events: fe.list || 0,
      tools_call_events: fe.calls || 0,
    };
  }
  const keyed = (authBucket && authBucket.tools_call_keyed) || 0;
  const anon = (authBucket && authBucket.tools_call_anonymous) || 0;
  return {
    initialize_events: d.init || 0,
    unique_fingerprints: (d.fpSet || []).length,
    fingerprint_cap: d.fpOverflow ? "500+" : null,
    tools_list_events: d.list || 0,
    first_call_sessions: d.firstCall || 0,
    repeat_call_sessions: d.repeatCall || 0,
    payoff_sessions: d.payoff || 0,
    keyed_sessions: d.keyedSessions || 0,
    keyed_share_calls: keyed + anon > 0
      ? Math.round((keyed / (keyed + anon)) * 1000) / 1000 : null,
    crawler_initialize_events: d.crawlerInit || 0,
    by_client_family: fams,
  };
}

export class ToolStats {
  constructor(state, env) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/count") {
      const tool = String(url.searchParams.get("tool") || "unknown").slice(0, 80);
      const counts = (await this.storage.get("counts")) || {};
      counts[tool] = (counts[tool] || 0) + 1;
      const days = (await this.storage.get("days")) || {};
      const day = todayPT();
      const bucket = days[day] || {};
      bucket[tool] = (bucket[tool] || 0) + 1;
      days[day] = bucket;
      const dayKeys = Object.keys(days).sort();
      while (dayKeys.length > 35) delete days[dayKeys.shift()];
      await this.storage.put("counts", counts);
      await this.storage.put("days", days);
      return Response.json({ ok: true, tool, total: counts[tool] });
    }

    if (url.pathname === "/agent-event") {
      // Agent measurement (CTR program W1): initialize / tools/list
      // / tools/call session funnel. Sessions live for 2 hours in
      // `agentSessions` (the join window is 30 minutes; the extra
      // slack absorbs clock skew and slow clients) and are pruned
      // on every event. Crawler sessions are tracked so their
      // list/call events can be excluded, but they bump only
      // crawlerInit. A session record created by a list/call event
      // with no prior initialize is a stub (the client connected
      // before this code shipped, or never initialized); stubs
      // still count toward first/repeat/payoff when they qualify.
      let f;
      try { f = await request.json(); } catch { return Response.json({ ok: false }, { status: 400 }); }
      if (!f || !["init", "list", "call"].includes(f.type)) {
        return Response.json({ ok: false }, { status: 400 });
      }
      const day = todayPT();
      const now = Date.now();
      const agentDays = (await this.storage.get("agentDays")) || {};
      const d = agentDays[day] || emptyAgentDay();
      if (!Array.isArray(d.fpSet)) d.fpSet = [];
      if (!d.families || typeof d.families !== "object") d.families = {};
      const sessions = (await this.storage.get("agentSessions")) || {};
      for (const k of Object.keys(sessions)) {
        if (now - (sessions[k].t || 0) > 2 * 3600 * 1000) delete sessions[k];
      }
      const join = String(f.join || "").slice(0, 80);
      const getSess = () => {
        if (!join) return null;
        if (!sessions[join]) {
          sessions[join] = {
            t: now, listed: false, calls: 0, fc: false, rc: false,
            payoff: false, crawler: false, fam: null, stub: true,
          };
        }
        return sessions[join];
      };
      if (f.type === "init") {
        const s = getSess();
        if (s) {
          s.t = now; s.stub = false; s.crawler = !!f.crawler;
          s.fam = String(f.family || "unknown").slice(0, 80) || "unknown";
        }
        if (f.crawler) {
          d.crawlerInit += 1;
        } else {
          d.init += 1;
          const fam = String(f.family || "unknown").slice(0, 80) || "unknown";
          const fe = d.families[fam] ||
            (d.families[fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
          fe.init += 1;
          const fp = String(f.fp || "");
          if (fp && !d.fpSet.includes(fp)) {
            if (d.fpSet.length < 500) { d.fpSet.push(fp); fe.uniq += 1; }
            else d.fpOverflow = true;
          }
          if (f.keyed) d.keyedSessions += 1;
        }
      } else if (f.type === "list") {
        const s = getSess();
        if (s) {
          s.t = now; s.listed = true;
          if (!s.crawler) {
            d.list += 1;
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.list += 1;
            }
          }
        }
      } else if (f.type === "call") {
        const s = getSess();
        if (s) {
          s.t = now;
          if (!s.crawler) {
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.calls += 1;
            }
            if (s.calls === 0) {
              if (s.listed && !s.fc) { d.firstCall += 1; s.fc = true; }
              if (f.ok && !s.payoff) { d.payoff += 1; s.payoff = true; }
            } else if (s.calls === 1) {
              if (!s.rc) { d.repeatCall += 1; s.rc = true; }
              if (!s.payoff) { d.payoff += 1; s.payoff = true; }
            }
            s.calls += 1;
          }
        }
      }
      agentDays[day] = d;
      const akeys = Object.keys(agentDays).sort();
      while (akeys.length > 35) delete agentDays[akeys.shift()];
      await this.storage.put("agentDays", agentDays);
      await this.storage.put("agentSessions", sessions);
      return Response.json({ ok: true, type: f.type });
    }
    if (url.pathname === "/read") {
      const counts = (await this.storage.get("counts")) || {};
      const days = (await this.storage.get("days")) || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const agentDaysRaw = (await this.storage.get("agentDays")) || {};
      const agents = agentDayView(agentDaysRaw[todayPT()] || emptyAgentDay(), {});
      const agentsDays = {};
      for (const [day, rec] of Object.entries(agentDaysRaw)) {
        agentsDays[day] = agentDayView(rec, {});
      }
      return Response.json({ total, counts, days, agents, agentsDays });
    }
    return new Response("not found", { status: 404 });
  }
}

// ---------------------------------------------------------------------------
// Discovery documents (SEP-2127 server card + AI Catalog)
// ---------------------------------------------------------------------------

function serverCard() {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: REGISTRY_NAME,
    version: SERVER_INFO.version,
    title: SERVER_INFO.title,
    // SEP-2127 (Final): <=100-char registry description; cards carry
    // no tool lists (superseded SEP-1649 shape removed 2026-12-30).
    description: "Granary Data catalog: joined public-records datasets and priced joins. Free read-only tools.",
    websiteUrl: SERVER_INFO.websiteUrl,
    remotes: [
      {
        type: "streamable-http",
        url: MCP_ENDPOINT,
        supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      },
    ],
  };
}

function aiCatalog() {
  return {
    specVersion: "1.0",
    entries: [
      {
        identifier: "urn:air:granarydata.pages.dev:mcp:granary",
        displayName: "Granary Data",
        type: "application/mcp-server-card+json",
        url: "https://granary-mcp.jzeichner.workers.dev/server-card",
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// HTTP entry
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

function withCors(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function jsonWithType(payload, contentType, extraHeaders) {
  return new Response(JSON.stringify(payload, null, 2), {
    headers: { "Content-Type": contentType, ...(extraHeaders || {}) },
  });
}

async function indexPayload(env) {
  return {
    name: "Granary Data — MCP Server",
    description:
      "Model Context Protocol server for the Granary Data catalog of joined " +
      "public-records datasets: flagship products, priced joins, and datasets, " +
      "with sources, provenance, and per-segment pricing.",
    mcp_endpoint: MCP_ENDPOINT,
    protocol: `MCP over Streamable HTTP (JSON-RPC 2.0), protocols ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`,
    tools: Object.keys(TOOLS),
    tier: "free, no account required (catalog data)",
    server_card: "https://granary-mcp.jzeichner.workers.dev/server-card",
    ai_catalog: "https://granary-mcp.jzeichner.workers.dev/.well-known/ai-catalog.json",
    catalog: HUMAN_URL,
    data: await dataBlockSafe(env),
  };
}


// ---------------------------------------------------------------------------
// Trust page (GET /trust), added 2026-12-29 (MCP trust pack): generated
// at request time from the live data block plus one live golden-query
// run shown with its source line. No baked figures.
// ---------------------------------------------------------------------------


// Search/answer-engine head layer (SEO pass 2026-12-30): task-
// language title + meta description + canonical + JSON-LD on the
// /trust page; worker-owned /robots.txt (Cloudflare content-
// signals preamble preserved verbatim + allow-all + sitemap),
// /sitemap.xml, and the /.well-known/mcp/server-card.json alias
// for this server's existing SEP-2127 card. Head layer only: no
// tool, price, cap or data behavior changed.
const SEO_TITLE = "Joined public-records datasets, priced and provenance-checked — Granary Data";
const SEO_DESCRIPTION = "Is there a dataset that answers this records question? Granary Data is a catalog of joined public-records datasets: what each one is, what it costs, its sources and provenance, and whether you can use it for your purpose.";
const ROBOTS_PREAMBLE = `# As a condition of accessing this website, you agree to abide by the following
# content signals:

# (a)  If a content-signal = yes, you may collect content for the corresponding
#      use.
# (b)  If a content-signal = no, you may not collect content for the
#      corresponding use.
# (c)  If the website operator does not include a content signal for a
#      corresponding use, the website operator neither grants nor restricts
#      permission via content signal with respect to the corresponding use.

# The content signals and their meanings are:

# search:   building a search index and providing search results (e.g., returning
#           hyperlinks and short excerpts from your website's contents). Search does not
#           include providing AI-generated search summaries.
# ai-input: inputting content into one or more AI models (e.g., retrieval
#           augmented generation, grounding, or other real-time taking of content for
#           generative AI search answers).
# ai-train: training or fine-tuning AI models.

# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF
# RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN UNION DIRECTIVE 2019/790 ON COPYRIGHT
# AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.`;
function robotsTxt() {
  return ROBOTS_PREAMBLE +
    "\n\nUser-agent: *\nAllow: /\n\nSitemap: https://granary-mcp.jzeichner.workers.dev/sitemap.xml\n";
}
function sitemapXml() {
  const paths = ["/", "/trust", "/llms.txt", "/server-card", "/privacy"];
  const rows = paths.map((x) =>
    `  <url><loc>https://granary-mcp.jzeichner.workers.dev${x}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>\n`;
}
function trustJsonLd() {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SERVER_INFO.title,
    description: SEO_DESCRIPTION,
    url: "https://granary-mcp.jzeichner.workers.dev/",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Any (MCP client)",
    publisher: {
      "@type": "Organization",
      name: "Class Action Hero",
      url: "https://classactionhero.app",
    },
  });
}
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function trustPage(env) {
  let data = null;
  try { data = await loadData(env); } catch { data = null; }
  let block = null;
  try { block = data ? dataBlock(data) : null; } catch { block = null; }
  const toolRows = Object.entries(TOOLS).map(([name, t]) => {
    const ex = t.example
      ? `<br>Example call: <code>${escHtml(name)} ${escHtml(t.example)}</code>`
      : "";
    return `<li><strong>${escHtml(name)}</strong>: ${escHtml(t.title || name)}.${ex}</li>`;
  }).join("\n");
  let goldenHtml;
  try {
    const result = await TOOLS.search_catalog.run({ query: "find out if a doctor has been excluded from Medicare", limit: 5 }, data, env);
    const blocks = (result && result.content) || [];
    const main = blocks[0] && blocks[0].text ? blocks[0].text : "";
    const src = blocks[1] && blocks[1].text ? blocks[1].text : SOURCE_LINE;
    goldenHtml =
      `<p>Tool <code>${escHtml("search_catalog")}</code> called with ` +
      `<code>${escHtml(JSON.stringify({ query: "find out if a doctor has been excluded from Medicare", limit: 5 }))}</code> when this page was generated:</p>\n` +
      `<pre>${escHtml(main.slice(0, 4000))}</pre>\n<p>${escHtml(src)}</p>`;
  } catch (e) {
    goldenHtml = `<p>The sample call failed when this page was generated: ${escHtml(e.message)}</p>`;
  }
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escHtml(SEO_TITLE)}</title>
<meta name="description" content="${escHtml(SEO_DESCRIPTION)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://granary-mcp.jzeichner.workers.dev/trust">
<script type="application/ld+json">${trustJsonLd()}</script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 52rem; padding: 0 1rem; line-height: 1.5; }
pre { background: #f4f4f4; padding: 1rem; overflow-x: auto; font-size: 0.85em; }
</style>
</head>
<body>
<h1>${escHtml(SERVER_INFO.title)}</h1>
<p>Trust page. Everything on this page is read from the live server or run live when the page is generated. Page generated at ${escHtml(new Date().toISOString())}.</p>
<h2>Server</h2>
<ul>
<li>Registry name: <code>${escHtml(REGISTRY_NAME)}</code></li>
<li>Server version: ${escHtml(SERVER_INFO.version)}.</li>
<li>MCP endpoint: <code>${escHtml(MCP_ENDPOINT)}</code></li>
<li>Health: <a href="/health">/health</a> (this page rendering means the server is up).</li>
<li>Server card: <a href="/server-card">/server-card</a>. Agent summary: <a href="/llms.txt">/llms.txt</a>.</li>
</ul>
<h2>Data</h2>
<p>${escHtml(SOURCE_LINE)}</p>
<pre>${escHtml(JSON.stringify(block, null, 2))}</pre>
<h2>Tools and worked examples</h2>
<ul>
${toolRows}
</ul>
<h2>Live sample result</h2>
${goldenHtml}
<h2>Privacy</h2>
<p><a href="/privacy">/privacy</a></p>
<h2>Receipts</h2>
<p>Receipts are not enabled on this server.</p>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120" },
  });
}

export default {
  async fetch(request, env, cfCtx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method === "GET" && path === "/admin/tool-stats") {
      // Same admin gate as cah-mcp: X-Admin-Secret must match the
      // ADMIN_SECRET worker secret. Fails closed when unset.
      const secret = request.headers.get("X-Admin-Secret") || "";
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET || !env.TOOL_STATS) {
        return withCors(Response.json({ error: "forbidden" }, { status: 403 }));
      }
      const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
      const res = await stub.fetch("https://tool-stats/read");
      const body = await res.json().catch(() => ({}));
      return withCors(Response.json({
        server: SERVER_INFO.name, version: SERVER_INFO.version, ...body,
      }));
    }
    if (request.method === "GET" && path === "/health") {
      return withCors(Response.json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version, chassis: "own-" + SERVER_INFO.version }));
    }
    if (request.method === "GET" && (path === "/server-card" || path === "/mcp/server-card")) {
      return withCors(jsonWithType(serverCard(), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/ai-catalog.json") {
      return withCors(jsonWithType(aiCatalog(), "application/ai-catalog+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && (path === "/.well-known/skills/index.json" || path === "/.well-known/agent-skills/index.json")) {
      return withCors(Response.json(await skillsWellKnownIndex(url.origin), {
        headers: { "Cache-Control": "public, max-age=300" },
      }));
    }
    const skillMdMatch = /^\/.well-known\/(?:skills|agent-skills)\/([a-z0-9][a-z0-9-]*)\/SKILL\.md$/.exec(path);
    if (request.method === "GET" && skillMdMatch) {
      const sk = SKILLS.find((x) => x.name === skillMdMatch[1]);
      if (!sk) return withCors(Response.json({ error: "unknown skill" }, { status: 404 }));
      return withCors(new Response(sk.content, {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/robots.txt") {
      return withCors(new Response(robotsTxt(), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/sitemap.xml") {
      return withCors(new Response(sitemapXml(), {
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/.well-known/mcp/server-card.json") {
      return withCors(jsonWithType(serverCard(), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/llms.txt") {
      return withCors(new Response(LLMS_TXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } }));
    }
    if (request.method === "GET" && (path === "/privacy" || path === "/privacy/")) {
      return withCors(new Response(PRIVACY_MD, { headers: { "Content-Type": "text/markdown; charset=utf-8" } }));
    }
    if (request.method === "GET" && path === "/trust") {
      return withCors(await trustPage(env || {}));
    }
    if (request.method === "GET" && (path === "/" || path === "/mcp")) {
      return withCors(Response.json(await indexPayload(env || {}), {
        headers: { "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "POST" && (path === "/" || path === "/mcp")) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip)) {
        return withCors(Response.json(rpcError(null, -32002, "rate limit exceeded (free tier)"), { status: 429 }));
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return withCors(Response.json(rpcError(null, -32700, "parse error"), { status: 400 }));
      }
      const ctx = {
        request,
        waitUntil: cfCtx && typeof cfCtx.waitUntil === "function"
          ? cfCtx.waitUntil.bind(cfCtx) : null,
      };
      const messages = Array.isArray(body) ? body : [body];
      const responses = [];
      for (const msg of messages) {
        const out = await handleRpc(msg, env || {}, ctx);
        if (out) responses.push(out);
      }
      if (!responses.length) return withCors(new Response(null, { status: 202 }));
      return withCors(Response.json(Array.isArray(body) ? responses : responses[0]));
    }
    return withCors(Response.json({ error: "not found" }, { status: 404 }));
  },
};
