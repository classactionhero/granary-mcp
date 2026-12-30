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

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0]; // latest supported
const SERVER_INFO = {
  name: "granary",
  version: "1.0.0",
  title: "Granary Data",
  websiteUrl: "https://granarydata.pages.dev/",
};
const REGISTRY_NAME = "app.classactionhero/granary";
const SOURCE = "Granary Data";
const CATALOG_URL = "https://granarydata.pages.dev/catalog.json";
const HUMAN_URL = "https://granarydata.pages.dev/";
const MCP_ENDPOINT = "https://granary-mcp.jzeichner.workers.dev/mcp";
const SOURCE_LINE =
  "Source: Granary Data. Catalog: https://granarydata.pages.dev/. " +
  "Priced joins and commissioned builds: https://granarydata.pages.dev/";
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

function shapeSearchRow(e) {
  return {
    id: e.id,
    name: e.name,
    family: e.family || null,
    tier: e.tier || null,
    shape: e.shape || null,
    summary: shortSummary(e.summary),
    price: priceState(e),
  };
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
    example: "{\"query\": \"lobbying\", \"limit\": 5}",
    title: "Search the Granary catalog",
    description:
      "Search the Granary Data catalog of joined public-records datasets " +
      "(314 entries: flagship products, priced joins, and datasets) by keyword. " +
      "Matches name, summary, family, sources, and id. Optional family and tier " +
      "filters narrow the results. Each result carries its price state: what is " +
      "free, what is paid, the price or per-segment prices where set.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200, examples: ["lobbying", "prescriber"], description: "Keyword or phrase to search for." },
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
    async run(args, data) {
      const q = String(args.query || "").toLowerCase().trim();
      if (!q) return toolError("query is required");
      const family = String(args.family || "").toLowerCase().trim();
      const tier = String(args.tier || "").toLowerCase().trim();
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 100);
      const hits = data.entries.filter((e) => {
        if (family && String(e.family || "").toLowerCase() !== family) return false;
        if (tier && String(e.tier || "").toLowerCase() !== tier) return false;
        return [e.name, e.summary, e.family, e.sources, e.id]
          .filter(Boolean)
          .some((f) => String(f).toLowerCase().includes(q));
      });
      const page = hits.slice(0, limit);
      return dataResult({
        query: args.query,
        family: args.family || null,
        tier: args.tier || null,
        count: hits.length,
        returned: page.length,
        results: page.map(shapeSearchRow),
      }, data);
    },
  },

  get_join: {
    example: "{\"id\": \"flagship-exclusion-screening\"} (use an id returned by search_catalog)",
    title: "Get one Granary catalog entry",
    description:
      "Get one Granary catalog entry by its id, with full detail: segment prices, " +
      "sources, provenance, caveat, prohibited uses, readiness, refresh cadence, " +
      "grade band, and the before/after join description. Use for questions about " +
      "one specific priced join, flagship product, or dataset.",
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
      "List the Granary catalog's families with entry counts, plus tier counts " +
      "(flagship, join, dataset) and the total entry count. Use to learn what " +
      "the catalog covers before searching, and to get the exact family names " +
      "accepted by the search_catalog family filter.",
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

function toolList() {
  return Object.entries(TOOLS).map(([name, t]) => {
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

export async function handleRpc(msg, env, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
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
      return rpcResult(id, { tools: toolList() });
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) return rpcError(id, -32602, `unknown tool: ${name}`);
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
        const result = await tool.run(params.arguments || {}, data);
        return rpcResult(id, result);
      } catch (e) {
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
    if (url.pathname === "/read") {
      const counts = (await this.storage.get("counts")) || {};
      const days = (await this.storage.get("days")) || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return Response.json({ total, counts, days });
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
    description: "Catalog of joined public-records datasets: flagship products, priced joins, and datasets with sources, provenance, and per-segment pricing. Free read-only tools, no account required.",
    websiteUrl: SERVER_INFO.websiteUrl,
    tools: Object.keys(TOOLS),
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
      return withCors(Response.json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version }));
    }
    if (request.method === "GET" && (path === "/server-card" || path === "/mcp/server-card")) {
      return withCors(jsonWithType(serverCard(), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/ai-catalog.json") {
      return withCors(jsonWithType(aiCatalog(), "application/ai-catalog+json", {
        "Cache-Control": "public, max-age=300",
      }));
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
