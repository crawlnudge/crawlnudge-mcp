// Live check against api.crawlnudge.com: node test/live.mjs < keyfile (reads the API key from stdin, never prints it).
// Submits only a URL the free pre-check rejects (0 credits) and checks 1 URL on demand (1 credit).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const key = readFileSync(0, "utf8").trim();
const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...process.env, CRAWLNUDGE_API_KEY: key } });
const client = new Client({ name: "live", version: "0" });
await client.connect(transport);
const text = (r) => r.content.map((c) => c.text).join("\n");
const json = (r) => JSON.parse(text(r).split("\n\n").slice(1).join("\n\n"));
const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); if (r.isError) throw new Error(name + ": " + text(r)); console.log(`${name}: ${text(r).split("\n")[0]}`); return json(r); };

const w0 = await call("get_wallet");
const pre = await call("precheck_urls", { urls: ["https://example.com/", "https://crawlnudge.com/cn-live-test-404"] });
assert.deepEqual(pre.results.map((x) => x.ok), [true, false]);
const job = await call("submit_urls", { mode: "standard", urls: ["https://crawlnudge.com/cn-live-test-404"], name: "integration live test (rejected only)", idempotency_key: "live-mcp-" + new Date().toISOString().slice(0, 13) });
assert.equal(job.counts.rejected, 1);
assert.equal(job.credits.model, "charged");
const w1 = await call("get_wallet");
assert.equal(w1.available, w0.available, "a rejected-only job costs nothing");
await call("get_job", { job_id: job.id });
const urls = await call("get_job_urls", { job_id: job.id, status: "rejected" });
assert.equal(urls.data.length, 1);
await call("list_jobs", { limit: 3 });
const chk = await call("check_index", { urls: ["https://example.com/"] });
assert.equal(chk.cost_credits, 1);
const bing = await client.callTool({ name: "submit_urls", arguments: { mode: "bing", urls: ["https://crawlnudge.com/cn-live-test-404"] } });
console.log("bing (expected paused):", text(bing).split("\n")[0]);
await client.close();
console.log("MCP live test passed");
