/**
 * The CrawlNudge MCP tools, shared by the stdio entry (index.ts) and the HTTP entry (http.ts).
 *
 * Tools that spend credits say so in their description and are not marked read-only,
 * so MCP clients ask the user before running them.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { Api, ApiError, defaultPay, Job, Mode, Pricing, noCheck, paidWithEconomy, payAllowed, PayWith, UNIT } from "./client.js";

export const VERSION = "1.5.0";

/** A new MCP server whose tools call the given API (one per stdio process, one per HTTP request). */
export function buildServer(api: Api): McpServer {
  const server = new McpServer({ name: "crawlnudge", version: VERSION });


  const NO_REFUND = "Credits are charged when the job is created and are not refunded for URLs that are not indexed; URLs the free pre-check rejects cost 0.";

  const mode = z.enum(["standard", "instant", "bing", "economy"]).describe("standard: standard queue. instant: priority queue, costs more credits per URL. Both get one free Google index check on day 3. bing: submitted to Bing, not checked (may be paused: error mode_unavailable). economy: bulk volume, paid from the separate Economy balance (Economy packs), reported as sent, no index check. Prices: crawlnudge.com/pricing; the job response shows credits_per_url.");
  const payWith = z.enum(["standard", "economy"]).describe("Which balance pays. Default: regular credits, Economy credits for economy jobs. instant and bing can also be paid with Economy credits (same credits per URL); jobs paid with Economy credits are reported as sent, with no day 3 index check. standard jobs always use regular credits, economy jobs always Economy credits.");
  const credits = (j: Pick<Job, "mode" | "pay_with">) => (paidWithEconomy(j) ? "Economy credits" : "credits");
  /** Refuse a combination the API refuses, before anything is sent. */
  function badPay(m: Mode, pay?: PayWith) {
    return payAllowed(m, pay) ? null : { isError: true, content: [{ type: "text" as const, text: m === "standard"
      ? "Standard jobs are paid with regular credits. To spend Economy credits on standard-queue URLs, use mode economy." : "Economy jobs are always paid with Economy credits." }] };
  }
  const urlList = (max: number) => z.array(z.string().url()).min(1).max(max);

  /** Text for the model: a one-line summary followed by the JSON payload. */
  function ok(summary: string, data: unknown) {
    return { content: [{ type: "text" as const, text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }] };
  }
  async function run<T>(fn: () => Promise<T>, summarize: (r: T) => string) {
    try {
      const r = await fn();
      return ok(summarize(r), r);
    } catch (e) {
      const msg = e instanceof ApiError ? `${e.code}: ${e.message}` : (e as Error).message;
      return { isError: true, content: [{ type: "text" as const, text: `CrawlNudge API error. ${msg}` }] };
    }
  }

  server.registerTool("get_wallet", {
    title: "Credit balance",
    description: "Available credits, and the separate Economy balance (pays for economy jobs, and for instant and bing jobs with pay_with economy).",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => run(() => api.wallet(), (w) => `${w.available} credits available` + (w.held ? `, ${w.held} held by older jobs` : "")
    + (w.economy_available ? `, ${w.economy_available} Economy credits.` : ".")));

  server.registerTool("get_pricing", {
    title: "Prices and modes",
    description: "Current prices: credits per URL for each mode (standard, instant, bing, economy), which balance pays for it, the on-demand index check rate, and the credit packs on sale with their USD price. Free, read-only. Use it before estimate_cost or submit_urls when the user asks what something costs or which mode to pick.",
    inputSchema: {},
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, () => run(() => api.pricing().then(summarizePricing), (p) => p.summary));

  server.registerTool("estimate_cost", {
    title: "Estimate a submission",
    description: "Maximum credits a submission would charge, at default prices. Free, no API call. URLs the pre-check rejects cost 0, so the real cost can be lower. " + NO_REFUND,
    inputSchema: { url_count: z.number().int().min(1).max(2000), mode, pay_with: payWith.optional() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, async ({ url_count, mode: m, pay_with }) => {
    const bad = badPay(m, pay_with);
    if (bad) return bad;
    const pay = pay_with ?? defaultPay(m);
    return ok(`Up to ${url_count * UNIT[m]} ${credits({ mode: m, pay_with: pay })} would be charged for ${url_count} ${m} URLs.`,
      { max_charge: url_count * UNIT[m], per_url: UNIT[m], balance: pay === "economy" ? "economy" : "credits" });
  });

  server.registerTool("precheck_urls", {
    title: "Free technical pre-check",
    description: "Checks status code, noindex, robots.txt and canonical for up to 50 URLs without submitting them. Free; charges nothing.",
    inputSchema: { urls: urlList(50) },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ urls }) => run(() => api.precheck(urls), (r) => `${r.results.filter((x) => x.ok).length} of ${r.results.length} URLs can be indexed.`));

  server.registerTool("submit_urls", {
    title: "Submit URLs (charges credits)",
    description: "Creates a job. Runs the free pre-check, then CHARGES the job's price (credits_per_url, see crawlnudge.com/pricing) for each URL that passes. " + NO_REFUND + " Standard and Instant URLs paid with regular credits get one free Google index check on day 3; Bing URLs and URLs paid with Economy credits are not checked. Economy jobs, and Instant or Bing jobs with pay_with economy, are charged to the separate Economy balance. Confirm the mode, the balance, the URL count and the cost with the user first.",
    inputSchema: {
      urls: urlList(2000),
      mode,
      pay_with: payWith.optional(),
      name: z.string().max(120).optional().describe("Job name shown in reports"),
      idempotency_key: z.string().max(100).optional().describe("Reuse to make retries safe: the same key within 24 h returns the first job"),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, ({ urls, mode: m, pay_with, name, idempotency_key }) => badPay(m, pay_with) ?? run(
    () => api.submit({ urls, mode: m, name: name ?? `MCP job ${new Date().toISOString().slice(0, 16).replace("T", " ")}`, ...(pay_with ? { pay_with } : {}) }, idempotency_key),
    (j) => `Job ${j.id}: ${j.counts.valid} URLs passed the pre-check, ${j.counts.rejected} rejected at 0 credits, ${j.credits.settled} ${credits(j)} charged.` + (j.next_check ? ` Index check: ${j.next_check.at}.` : noCheck(j) && j.mode !== "bing" ? " No index check (paid with Economy credits)." : ""),
  ));

  server.registerTool("list_jobs", {
    title: "List jobs",
    description: "Most recent jobs first, with counts of indexed, not indexed and pending URLs.",
    inputSchema: { status: z.enum(["running", "complete"]).optional(), limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ status, limit }) => run(() => api.listJobs({ status, limit }), (r) => `${r.data.length} jobs.`));

  server.registerTool("get_job", {
    title: "Job summary",
    description: "Counts, credits charged and the day 3 index check time for one job.",
    inputSchema: { job_id: z.string() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ job_id }) => run(() => api.getJob(job_id), (j) => j.mode === "bing"
    ? `${j.name}: ${j.counts.not_checked ?? 0} submitted to Bing, ${j.counts.pending} waiting.`
    : noCheck(j) ? `${j.name}: ${j.counts.not_checked ?? 0} sent (${j.mode === "economy" ? "Economy" : "paid with Economy credits"}, no index check), ${j.counts.pending} waiting.`
    : `${j.name}: ${j.counts.indexed} indexed, ${j.counts.not_indexed} not indexed, ${j.counts.pending} waiting for the check.`));

  server.registerTool("get_job_urls", {
    title: "URLs in a job",
    description: "Per-URL pre-check result, index status and credits. Filter by status: indexed, pending, not_indexed (not found at the day 3 check), not_checked (Bing, or paid with Economy credits: sent) or rejected.",
    inputSchema: { job_id: z.string(), status: z.enum(["indexed", "pending", "not_indexed", "not_checked", "rejected"]).optional(), limit: z.number().int().min(1).max(2000).optional() },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, ({ job_id, status, limit }) => run(() => api.jobUrls(job_id, { status, limit }), (r) => `${r.data.length} URLs.`));

  server.registerTool("rerun_job", {
    title: "Rerun URLs (charges credits)",
    description: "Creates a new job from URLs of an earlier job: scope 'refunded' (every URL not indexed at its last check), 'rejected' (pre-check runs again), 'all' (everything not still being checked) or 'urls' with a list. CHARGES credits like submit_urls. Without mode and pay_with it keeps the earlier job's mode and balance. Confirm with the user first.",
    inputSchema: { job_id: z.string(), scope: z.enum(["refunded", "rejected", "all", "urls"]), mode: mode.optional(), pay_with: payWith.optional(), urls: z.array(z.string().url()).optional() },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, ({ job_id, scope, mode: m, pay_with, urls }) => (m && badPay(m, pay_with)) || run(() => api.rerun(job_id, { scope, mode: m, urls, ...(pay_with ? { pay_with } : {}) }),
    (j) => `Rerun job ${j.id}: ${j.counts.valid} URLs queued, ${j.credits.settled} ${credits(j)} charged.`));

  server.registerTool("check_index", {
    title: "Check index status now",
    description: "On-demand Google index check for all valid URLs of a job, or a list of URLs. It COSTS credits: 1 credit per 10 URLs, counted across your checks (the remainder carries over to the next check, so cost_credits can be 0; get_pricing gives the current rate). It marks pending URLs it finds as indexed. The free day 3 check runs anyway, so only use this when the user asks (for example to re-check after day 3). Works on jobs paid with Economy credits too (the check is paid with regular credits). Not for Bing jobs.",
    inputSchema: {
      job_id: z.string().optional(),
      urls: z.array(z.string().url()).max(100).optional(),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, ({ job_id, urls }) => {
    if (!job_id && !urls?.length) return Promise.resolve({ isError: true, content: [{ type: "text" as const, text: "Give a job_id or a list of urls." }] });
    return run(() => api.checkIndex({ job_id, urls }),
      (r) => `${r.results.filter((x) => x.indexed).length} of ${r.results.length} URLs are in the index. ${r.cost_credits} credits charged.`);
  });

  return server;
}

/** The pricing payload for the model: modes, the check rate and packs with the USD price per 1,000 credits. */
function summarizePricing(p: Pricing) {
  const r = p.rules;
  const modes = [
    { mode: "standard", credits_per_url: r.credits_standard, balance: "credits", index_check: "free Google check on day 3" },
    { mode: "instant", credits_per_url: r.credits_instant, balance: "credits, or Economy credits with pay_with economy (then no index check)", index_check: "free Google check on day 3 (paid with credits)" },
    { mode: "bing", credits_per_url: r.credits_bing, balance: "credits, or Economy credits with pay_with economy", index_check: "none (submitted to Bing, not checked)" },
    { mode: "economy", credits_per_url: r.credits_economy, balance: "Economy credits only", index_check: "none (reported as sent)" },
  ];
  const packs = p.data.map((k) => ({
    name: k.name, balance: k.kind === "economy" ? "Economy credits" : "credits", credits: k.credits, price_usd: Number(k.price_usd),
    usd_per_1000_credits: Math.round((Number(k.price_usd) / k.credits) * 1000 * 100) / 100,
    ...(k.highlight ? { most_popular: true } : {}),
  }));
  const cheapest = (kind: string) => packs.filter((k) => k.balance === kind).sort((a, b) => a.price_usd - b.price_usd)[0];
  const c = cheapest("credits"), e = cheapest("Economy credits");
  const summary = `Standard ${r.credits_standard}, Instant ${r.credits_instant}, Bing ${r.credits_bing} credits per URL; Economy ${r.credits_economy} Economy credit per URL; on-demand check 1 credit per ${r.check_urls_per_credit} URLs.`
    + (c ? ` Credit packs from $${c.price_usd} (${c.credits} credits)` : "") + (e ? `, Economy packs from $${e.price_usd} (${e.credits} Economy credits).` : ".");
  return {
    summary,
    modes,
    on_demand_check: { credits: 1, per_urls: r.check_urls_per_credit, note: "counted across checks; the remainder carries over" },
    packs,
    rules: "Credits are charged when a job is created; URLs the free pre-check rejects cost 0; no automatic refunds for URLs that are not indexed.",
    pricing_page: "https://crawlnudge.com/pricing",
  };
}
