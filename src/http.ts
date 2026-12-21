#!/usr/bin/env node
/**
 * CrawlNudge MCP server over Streamable HTTP (the remote endpoint, https://mcp.crawlnudge.com/mcp).
 *
 *   PORT=8085 CRAWLNUDGE_API_BASE=http://127.0.0.1:8080/v1 node dist/http.js
 *
 * Clients send their own CrawlNudge API key: `Authorization: Bearer cn_live_…`. The server keeps no state
 * and stores no key: each POST builds a server for that key and passes the key on to the API, which checks
 * it and charges credits. Without a key, clients may connect and list the tools (directories scan them);
 * running a tool needs a key (401 otherwise). `Authorization: Bearer demo` uses the in-memory demo account
 * (no API calls), so anyone can try the tools.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { Api, ApiError, HttpApi, MockApi } from "./client.js";
import { buildServer, VERSION } from "./server.js";

const PORT = Number(process.env.PORT ?? 8085);
const HOST = process.env.HOST ?? "127.0.0.1";
const API_BASE = process.env.CRAWLNUDGE_API_BASE || undefined;
const DOCS = "https://crawlnudge.com/docs#mcp";
const MAX_BODY = 1_000_000;
const KEY_RE = /^cn_[a-z]+_[A-Za-z0-9]{16,64}$/;

const CORS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
  "Access-Control-Max-Age": "86400",
};

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  if (res.headersSent) return;
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { ...CORS, "Content-Type": typeof body === "string" ? "text/plain; charset=utf-8" : "application/json", ...headers });
  res.end(text);
}

/** A JSON-RPC error with no id, for requests that never reach the MCP server. */
const rpcError = (code: number, message: string) => ({ jsonrpc: "2.0", error: { code, message }, id: null });

function unauthorized(res: ServerResponse, message: string) {
  send(res, 401, rpcError(-32001, message), {
    "WWW-Authenticate": `Bearer realm="CrawlNudge", error="invalid_token", error_description="${message.replace(/"/g, "'")}"`,
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  // Read to the end even when too large (and drop the rest), so the 413 reaches the client instead of a reset.
  // nginx caps bodies at 1 MB in production, so this only matters for direct connections.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY) chunks.push(chunk as Buffer);
  }
  if (size > MAX_BODY) throw new ApiError(413, "too_large", "Request body is larger than 1 MB.");
  return Buffer.concat(chunks).toString("utf8");
}

const header = (req: IncomingMessage, name: string) => {
  const v = req.headers[name];
  return (Array.isArray(v) ? v[0] : v)?.trim() ?? "";
};

/** Client IP and country for the API's request log (nginx and Cloudflare set these). */
function forwarded(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = { "User-Agent": `crawlnudge-mcp/${VERSION} (remote)` };
  const ip = header(req, "cf-connecting-ip") || header(req, "x-real-ip");
  if (ip) out["CF-Connecting-IP"] = ip;
  const country = header(req, "cf-ipcountry");
  if (country) out["CF-IPCountry"] = country;
  return out;
}

/** JSON-RPC methods that work without a key: connecting, listing and notifications. tools/call never does. */
const PUBLIC_METHODS = new Set(["initialize", "ping", "tools/list", "prompts/list", "resources/list", "resources/templates/list"]);
const isPublicMethod = (m: string) => PUBLIC_METHODS.has(m) || m.startsWith("notifications/");

const methodsOf = (body: unknown): string[] =>
  (Array.isArray(body) ? body : [body]).map((m) => {
    const msg = m as { method?: string; params?: { name?: string } } | null;
    if (!msg?.method) return "?";
    return msg.method === "tools/call" && msg.params?.name ? `tools/call:${msg.params.name}` : msg.method;
  });

/** Handles /mcp. Sets ctx.note (shown in the log line) before anything is sent. */
async function handleMcp(req: IncomingMessage, res: ServerResponse, ctx: { note: string }): Promise<void> {
  if (req.method === "GET" || req.method === "DELETE") {
    // Stateless server: no standalone SSE stream and no sessions to end.
    ctx.note = "-";
    send(res, 405, rpcError(-32000, "Method not allowed. Send JSON-RPC requests with POST."), { Allow: "POST, OPTIONS" });
    return;
  }
  if (req.method !== "POST") {
    ctx.note = "-";
    send(res, 405, rpcError(-32000, "Method not allowed."), { Allow: "POST, OPTIONS" });
    return;
  }

  const auth = header(req, "authorization");
  const token = /^Bearer\s+(.+)$/i.exec(auth)?.[1]?.trim() ?? "";
  const demo = token === "demo";
  if (token && !demo && !KEY_RE.test(token)) {
    ctx.note = "bad-key";
    unauthorized(res, "That is not a CrawlNudge API key. Keys start with cn_live_.");
    return;
  }

  let body: unknown;
  try {
    body = JSON.parse(await readBody(req));
  } catch (e) {
    ctx.note = "bad-body";
    if (e instanceof ApiError) send(res, 413, rpcError(-32600, e.message));
    else send(res, 400, rpcError(-32700, "Parse error: the body must be JSON-RPC."));
    return;
  }
  const methods = methodsOf(body);

  if (!token) {
    // Without a key, clients and directories may connect and list the tools (the same list is public on
    // GitHub and npm); running any tool needs a key.
    if (!methods.every(isPublicMethod)) {
      ctx.note = `no-auth ${methods.join(",")}`;
      unauthorized(res, `Missing API key. Send "Authorization: Bearer <your CrawlNudge API key>" (create one at https://app.crawlnudge.com), or "Bearer demo" to try the tools. Setup: ${DOCS}`);
      return;
    }
  }
  ctx.note = `${!token ? "anon" : demo ? "demo" : "key"} ${methods.join(",")}`;

  // Anonymous requests only list tools, so the demo account behind them is never called.
  const api: Api = !token || demo ? new MockApi() : new HttpApi(token, API_BASE, forwarded(req));
  if (token && !demo && methods.includes("initialize")) {
    // Check the key once per connection, so clients get a clear 401 instead of failing tool calls later.
    try {
      await api.wallet();
    } catch (e) {
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        ctx.note = "rejected-key";
        unauthorized(res, `The API key was not accepted (${e.code}). Check it in the app under API keys.`);
        return;
      }
      // Any other error (API busy or down): let the client connect; tool calls report the error.
    }
  }

  // Both content types must be accepted by the client (spec); some scanners send only one, and we answer JSON anyway.
  const accept = header(req, "accept");
  if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
    req.headers.accept = "application/json, text/event-stream";
  }

  const server = buildServer(api);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  for (const [k, v] of Object.entries(CORS)) res.setHeader(k, v);
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

const http = createServer(async (req, res) => {
  const started = Date.now();
  const path = (req.url ?? "/").split("?")[0];
  const ctx = { note: "-" };
  // One line per request. Never log the Authorization header or the request body.
  res.on("finish", () => console.log(`${req.method} ${path} ${res.statusCode} ${Date.now() - started}ms ${ctx.note}`));
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      res.end();
    } else if (path === "/mcp" || path === "/mcp/") {
      await handleMcp(req, res, ctx);
    } else if (path === "/healthz") {
      send(res, 200, "ok");
    } else if (path === "/" && req.method === "GET") {
      res.writeHead(302, { Location: DOCS });
      res.end();
    } else {
      send(res, 404, { error: "not_found", message: `The MCP endpoint is /mcp. Setup: ${DOCS}` });
    }
  } catch (e) {
    ctx.note = `error ${(e as Error).message}`;
    send(res, 500, rpcError(-32603, "Internal error."));
  }
});

http.requestTimeout = 110_000;   // Cloudflare cuts proxied requests at 100 s
http.headersTimeout = 15_000;
http.keepAliveTimeout = 65_000;

http.listen(PORT, HOST, () => console.log(`crawlnudge MCP ${VERSION} (HTTP) on http://${HOST}:${PORT}/mcp, API ${API_BASE ?? "https://api.crawlnudge.com/v1"}`));

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    http.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
