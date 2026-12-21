// End-to-end smoke test over stdio against the mock account: node test/smoke.mjs (after npm run build)
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({ command: process.execPath, args: ["dist/index.js"], env: { ...process.env, CRAWLNUDGE_MOCK: "1" } });
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

const text = (r) => r.content.map((c) => c.text).join("\n");
const json = (r) => JSON.parse(text(r).split("\n\n").slice(1).join("\n\n"));

const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
assert.deepEqual(names, ["check_index", "estimate_cost", "get_job", "get_job_urls", "get_pricing", "get_wallet", "list_jobs", "precheck_urls", "rerun_job", "submit_urls"]);
assert.equal(tools.find((x) => x.name === "get_pricing").annotations.readOnlyHint, true);
for (const t of ["submit_urls", "rerun_job", "check_index"]) assert.equal(tools.find((x) => x.name === t).annotations.readOnlyHint, false, t);
console.log("tools:", names.join(", "));

const price = await client.callTool({ name: "get_pricing", arguments: {} });
console.log(text(price).split("\n")[0]);
assert.match(text(price), /^Standard 1, Instant 10, Bing 10 credits per URL/);
assert.equal(json(price).modes.length, 4);
const w0 = json(await client.callTool({ name: "get_wallet", arguments: {} }));
const sub = await client.callTool({ name: "submit_urls", arguments: { mode: "standard", urls: ["https://a.example/1/", "https://a.example/2/", "https://a.example/noindex-draft/"], idempotency_key: "smoke-1" } });
const job = json(sub);
console.log(text(sub).split("\n")[0]);
assert.equal(job.counts.valid, 2);
assert.equal(job.counts.rejected, 1);
const again = json(await client.callTool({ name: "submit_urls", arguments: { mode: "standard", urls: ["https://a.example/1/"], idempotency_key: "smoke-1" } }));
assert.equal(again.id, job.id, "idempotency key returns the first job");
const w1 = json(await client.callTool({ name: "get_wallet", arguments: {} }));
assert.equal(w0.available - w1.available, 2, "2 credits charged at submission");
assert.equal(job.credits.model, "charged");
assert.equal(job.next_check.key, "D3");

const chk = await client.callTool({ name: "check_index", arguments: { job_id: job.id } });
console.log(text(chk).split("\n")[0]);
assert.equal(json(chk).cost_credits, 1);

const jobs = json(await client.callTool({ name: "list_jobs", arguments: {} }));
const old = jobs.data.find((j) => j.counts.not_indexed > 0);
const rr = await client.callTool({ name: "rerun_job", arguments: { job_id: old.id, scope: "refunded", mode: "instant" } });
console.log(text(rr).split("\n")[0]);
assert.equal(json(rr).parent_id, old.id);

const bing = json(await client.callTool({ name: "submit_urls", arguments: { mode: "bing", urls: ["https://b.example/1/"] } }));
assert.equal(bing.credits.settled, 10);
assert.equal(bing.next_check, null);
const eco = json(await client.callTool({ name: "submit_urls", arguments: { mode: "economy", urls: ["https://e.example/1/", "https://e.example/2/"] } }));
assert.equal(eco.credits.settled, 2);
assert.equal(eco.next_check, null);
const w2 = json(await client.callTool({ name: "get_wallet", arguments: {} }));
assert.equal(w2.economy_available, 4998);

// Economy credits pay for instant and bing too (same credits per URL, no index check).
const ie = await client.callTool({ name: "submit_urls", arguments: { mode: "instant", pay_with: "economy", urls: ["https://ie.example/1/", "https://ie.example/2/"] } });
console.log(text(ie).split("\n")[0]);
assert.equal(json(ie).pay_with, "economy");
assert.equal(json(ie).credits.settled, 20);
assert.equal(json(ie).next_check, null);
assert.match(text(ie), /20 Economy credits charged/);
const be = json(await client.callTool({ name: "submit_urls", arguments: { mode: "bing", pay_with: "economy", urls: ["https://be.example/1/"] } }));
assert.equal(be.pay_with, "economy");
const w3 = json(await client.callTool({ name: "get_wallet", arguments: {} }));
assert.equal(w3.economy_available, 4998 - 30);
assert.equal(w3.available, w2.available);
const est = await client.callTool({ name: "estimate_cost", arguments: { url_count: 5, mode: "bing", pay_with: "economy" } });
assert.match(text(est), /50 Economy credits/);
const std = await client.callTool({ name: "submit_urls", arguments: { mode: "standard", pay_with: "economy", urls: ["https://x.example/1/"] } });
assert.equal(std.isError, true);
const rre = json(await client.callTool({ name: "rerun_job", arguments: { job_id: json(ie).id, scope: "all" } }));
assert.equal(rre.pay_with, "economy");   // a rerun keeps the parent's balance

const bad = await client.callTool({ name: "get_job", arguments: { job_id: "job_nope" } });
assert.equal(bad.isError, true);
console.log("error path:", text(bad));

await client.close();
console.log("MCP smoke test passed");
