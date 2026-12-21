// HTTP transport test: node test/http.mjs (after npm run build).
// Starts dist/http.js against a fake CrawlNudge API on localhost and checks auth, demo mode and forwarding.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const GOOD = "cn_live_" + "a".repeat(40);
const REVOKED = "cn_live_" + "b".repeat(40);

// Fake API: accepts GOOD, refuses everything else, records what it was sent.
const seen = [];
const api = createServer((req, res) => {
  seen.push({ path: req.url, auth: req.headers.authorization, ip: req.headers["cf-connecting-ip"], country: req.headers["cf-ipcountry"], ua: req.headers["user-agent"] });
  res.setHeader("Content-Type", "application/json");
  if (req.headers.authorization !== `Bearer ${GOOD}`) {
    res.writeHead(401).end(JSON.stringify({ error: { code: "invalid_api_key", message: "Invalid API key." } }));
    return;
  }
  if (req.url === "/v1/wallet") res.end(JSON.stringify({ available: 77, held: 0, economy_available: 0 }));
  else res.writeHead(404).end(JSON.stringify({ error: { code: "not_found", message: "No such thing." } }));
});
await new Promise((r) => api.listen(0, "127.0.0.1", r));
const apiBase = `http://127.0.0.1:${api.address().port}/v1`;

const port = 18000 + Math.floor(Math.random() * 1000);
const child = spawn(process.execPath, ["dist/http.js"], { env: { ...process.env, PORT: String(port), CRAWLNUDGE_API_BASE: apiBase }, stdio: ["ignore", "pipe", "inherit"] });
const logs = [];
child.stdout.on("data", (d) => logs.push(...d.toString().trim().split("\n")));
const base = `http://127.0.0.1:${port}`;
for (let i = 0; i < 50; i++) {
  try { if ((await fetch(base + "/healthz")).ok) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } };
const post = (headers, body = init) => fetch(base + "/mcp", { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const connect = async (token, extra = {}) => {
  const client = new Client({ name: "http-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp"), { requestInit: { headers: { Authorization: `Bearer ${token}`, ...extra } } }));
  return client;
};
const text = (r) => r.content.map((c) => c.text).join("\n");

try {
  // No key, wrong key format, revoked key: 401 with WWW-Authenticate.
  // Without a key: connecting and listing tools work (directory scanners), running a tool does not.
  const seenBeforeAnon = seen.length;
  let r = await post({});
  assert.equal(r.status, 200, "initialize works without a key");
  assert.equal((await r.json()).result.serverInfo.name, "crawlnudge");
  r = await post({}, { jsonrpc: "2.0", id: 2, method: "tools/list" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).result.tools.length, 10, "tools/list works without a key");
  const anon = new Client({ name: "anon", version: "0" });
  await anon.connect(new StreamableHTTPClientTransport(new URL(base + "/mcp")));
  assert.equal((await anon.listTools()).tools.length, 10, "an SDK client without a key can list tools");
  await assert.rejects(anon.callTool({ name: "get_wallet", arguments: {} }), "tools/call without a key fails");
  await anon.close().catch(() => {});
  r = await post({}, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_wallet", arguments: {} } });
  assert.equal(r.status, 401, "tools/call needs a key");
  assert.match(r.headers.get("www-authenticate"), /^Bearer realm="CrawlNudge"/);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  r = await post({}, [{ jsonrpc: "2.0", id: 4, method: "tools/list" }, { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_wallet", arguments: {} } }]);
  assert.equal(r.status, 401, "a batch with a tool call needs a key");
  assert.equal(seen.length, seenBeforeAnon, "anonymous requests never call the API");
  r = await post({ Authorization: "Bearer hello" });
  assert.equal(r.status, 401);
  r = await post({ Authorization: `Bearer ${REVOKED}` });
  assert.equal(r.status, 401, "a key the API refuses is refused at initialize");
  assert.match((await r.json()).error.message, /invalid_api_key/);
  console.log("auth: no key lists tools but cannot run them; malformed and refused keys get 401");

  // Demo mode: the full tool set, no API calls.
  const before = seen.length;
  const demo = await connect("demo");
  const { tools } = await demo.listTools();
  assert.equal(tools.length, 10);
  const w = await demo.callTool({ name: "get_wallet", arguments: {} });
  assert.match(text(w), /^\d+ credits available/);
  const sub = await demo.callTool({ name: "submit_urls", arguments: { mode: "standard", urls: ["https://a.example/1/"] } });
  assert.match(text(sub), /1 URLs passed the pre-check/);
  await demo.close();
  assert.equal(seen.length, before, "demo mode never calls the API");
  console.log(`demo: ${tools.length} tools, wallet and submit work, no API calls`);

  // A real key: passed on to the API with the client's IP and country, never logged.
  const live = await connect(GOOD, { "CF-Connecting-IP": "203.0.113.9", "CF-IPCountry": "VN" });
  const lw = await live.callTool({ name: "get_wallet", arguments: {} });
  assert.match(text(lw), /^77 credits available/);
  const miss = await live.callTool({ name: "get_job", arguments: { job_id: "job_x" } });
  assert.equal(miss.isError, true);
  await live.close();
  const last = seen.at(-2);
  assert.equal(last.auth, `Bearer ${GOOD}`);
  assert.equal(last.ip, "203.0.113.9");
  assert.equal(last.country, "VN");
  assert.match(last.ua, /crawlnudge-mcp\/1\.5\.0 \(remote\)/);
  console.log("key: wallet from the API, IP and country forwarded, API errors reach the client");

  // Scanners that only accept JSON still get an answer; GET is 405; big bodies are refused.
  r = await post({ Authorization: "Bearer demo", Accept: "application/json" });
  assert.equal(r.status, 200);
  assert.equal((await r.json()).result.serverInfo.name, "crawlnudge");
  assert.equal((await fetch(base + "/mcp", { headers: { Authorization: "Bearer demo" } })).status, 405);
  r = await post({ Authorization: "Bearer demo" }, "x".repeat(1_100_000));
  assert.equal(r.status, 413);
  r = await post({ Authorization: "Bearer demo" }, "{not json");
  assert.equal(r.status, 400);
  assert.equal((await fetch(base + "/", { redirect: "manual" })).status, 302);
  assert.equal((await fetch(base + "/nope")).status, 404);
  console.log("edge cases: JSON-only Accept ok, GET 405, 1 MB limit, parse error, / redirects, 404");

  await new Promise((r) => setTimeout(r, 200));
  assert.ok(logs.some((l) => / \/mcp 200 .* key tools\/call:get_wallet/.test(l)), "log line names the tool");
  assert.ok(!logs.some((l) => l.includes(GOOD) || l.includes(REVOKED)), "keys never reach the log");
  console.log("log: one line per request, no keys");
  console.log("MCP HTTP test passed");
} finally {
  child.kill();
  api.close();
}
