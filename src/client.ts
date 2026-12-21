/**
 * Minimal client for the CrawlNudge REST API v1 (https://crawlnudge.com/docs).
 * With CRAWLNUDGE_MOCK=1 it answers from an in-memory account instead, so the server can be tried without a key.
 */
import { createHash, randomUUID } from "node:crypto";

export type Mode = "standard" | "instant" | "bing" | "economy";
/** The balance that pays: Economy credits pay for economy, instant and bing jobs; standard jobs use regular credits. */
export type PayWith = "standard" | "economy";
export type UrlStatus = "indexed" | "pending" | "not_indexed" | "not_checked" | "rejected";

export interface Job {
  id: string;
  name: string;
  mode: Mode;
  /** Balance that paid for the job (API v1 since Dec 19, 2026). */
  pay_with?: PayWith;
  /** Whether the day 3 Google index check runs. */
  index_check?: boolean;
  status: "running" | "complete";
  created_at: string;
  parent_id?: string | null;
  credits_per_url?: number;
  counts: { submitted: number; rejected: number; valid: number; indexed: number; pending: number; not_indexed: number; not_checked?: number; refunded?: number };
  /** model "charged": credits are taken at submission (settled), nothing is held or refunded. "refund": older jobs. */
  credits: { model?: "charged" | "refund"; held: number; settled: number; refunded: number };
  rejected?: { url: string; reason: string }[];
  next_check?: { key?: string; label: string; at: string } | null;
  final_check_at?: string | null;
}

export interface JobUrl {
  url: string;
  precheck: { status: string };
  index: { status: string; check?: string };
  credits: { state: string; amount: number };
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

export interface Api {
  /** economy_available: the separate Economy balance (Economy packs; pays for economy, instant and bing jobs). */
  wallet(): Promise<{ available: number; held: number; economy_available?: number }>;
  precheck(urls: string[]): Promise<{ results: { url: string; ok: boolean; reason?: string; http_status?: number }[] }>;
  submit(body: SubmitBody, idempotencyKey?: string): Promise<Job>;
  listJobs(q: { status?: string; limit?: number }): Promise<{ data: Job[] }>;
  getJob(id: string): Promise<Job>;
  jobUrls(id: string, q: { status?: UrlStatus; limit?: number }): Promise<{ data: JobUrl[] }>;
  rerun(id: string, body: RerunBody): Promise<Job>;
  checkIndex(body: { job_id?: string; urls?: string[] }): Promise<{ cost_credits: number; results: { url: string; indexed: boolean }[] }>;
  /** Public prices: credits per URL for each mode, the on-demand check rate and the credit packs on sale. No key needed. */
  pricing(): Promise<Pricing>;
}

export interface Pack { code: string; name: string; kind: "standard" | "economy"; price_usd: string; credits: number; highlight?: boolean; max_per_30_days?: number }
export interface Pricing {
  data: Pack[];
  rules: { credits_standard: number; credits_instant: number; credits_bing: number; credits_economy: number; check_urls_per_credit: number; [k: string]: number };
}

/** Where the public prices come from (the same data as crawlnudge.com/pricing). */
export const PRICING_URL = "https://crawlnudge.com/api/public/packs";

export interface SubmitBody { name: string; mode: Mode; urls: string[]; pay_with?: PayWith }
export interface RerunBody { scope: string; mode?: Mode; urls?: string[]; pay_with?: PayWith }

// Default prices for estimates and the mock account; the real price of a job comes back as credits_per_url.
// Paid with Economy credits, instant and bing cost the same number of credits per URL.
export const UNIT: Record<Mode, number> = { standard: 1, instant: 10, bing: 10, economy: 1 };
/** The balance a job of this mode uses when pay_with is left out. */
export const defaultPay = (m: Mode): PayWith => (m === "economy" ? "economy" : "standard");
/** Whether a job was paid with Economy credits (older API answers have no pay_with: only economy jobs were). */
export const paidWithEconomy = (j: Pick<Job, "mode" | "pay_with">) => (j.pay_with ?? defaultPay(j.mode)) === "economy";
/** Jobs with no index check: Bing, and jobs paid with Economy credits (no add-on here). Their URLs close as not_checked once sent. */
export const noCheck = (j: Pick<Job, "mode" | "pay_with" | "index_check">) =>
  j.index_check != null ? !j.index_check : j.mode === "bing" || paidWithEconomy(j);
/** The same rule the API applies: standard only with regular credits, economy only with Economy credits. */
export function payAllowed(m: Mode, pay?: PayWith): boolean {
  return !pay || (pay === "economy" ? m !== "standard" : m !== "economy");
}

/** The free day 3 check: the first 23:00 UTC at least 72 hours after submission. */
export function freeCheckAt(submitted: Date): Date {
  const min = submitted.getTime() + 72 * 3600e3;
  const d = new Date(min);
  d.setUTCHours(23, 0, 0, 0);
  return d.getTime() >= min ? d : new Date(d.getTime() + 864e5);
}

export class HttpApi implements Api {
  /** extra: headers sent with every call (the HTTP server passes the client's IP and country on). */
  constructor(private key: string, private base = "https://api.crawlnudge.com/v1", private extra: Record<string, string> = {},
              private pricingUrl = process.env.CRAWLNUDGE_PRICING_URL || PRICING_URL) {}

  private async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const res = await fetch(this.base + path, {
      method,
      headers: { "User-Agent": "crawlnudge-mcp/1.5", ...this.extra, Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let data: any = {};
    try { data = text ? JSON.parse(text) : {}; } catch { if (res.ok) throw new ApiError(502, "bad_response", "The CrawlNudge API sent an unreadable answer. Try again shortly."); }
    if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? `http_${res.status}`, data?.error?.message ?? res.statusText);
    return data as T;
  }

  wallet() { return this.call<{ available: number; held: number }>("GET", "/wallet"); }
  precheck(urls: string[]) { return this.call<any>("POST", "/precheck", { urls }); }
  submit(body: SubmitBody, idempotencyKey?: string) {
    return this.call<Job>("POST", "/jobs", { ...body, source: "mcp" }, idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {});
  }
  listJobs(q: { status?: string; limit?: number }) {
    const p = new URLSearchParams();
    if (q.status) p.set("status", q.status);
    p.set("limit", String(q.limit ?? 20));
    return this.call<{ data: Job[] }>("GET", `/jobs?${p}`);
  }
  getJob(id: string) { return this.call<Job>("GET", `/jobs/${encodeURIComponent(id)}`); }
  jobUrls(id: string, q: { status?: UrlStatus; limit?: number }) {
    const p = new URLSearchParams();
    if (q.status) p.set("status", q.status);
    p.set("limit", String(q.limit ?? 100));
    return this.call<{ data: JobUrl[] }>("GET", `/jobs/${encodeURIComponent(id)}/urls?${p}`);
  }
  rerun(id: string, body: RerunBody) { return this.call<Job>("POST", `/jobs/${encodeURIComponent(id)}/rerun`, body); }
  checkIndex(body: { job_id?: string; urls?: string[] }) { return this.call<any>("POST", "/index-checks", { ...body, provider: "crawlnudge" }); }
  async pricing(): Promise<Pricing> {
    const res = await fetch(this.pricingUrl, { headers: { Accept: "application/json", "User-Agent": "crawlnudge-mcp/1.5" }, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new ApiError(res.status, `http_${res.status}`, "Could not load prices. See https://crawlnudge.com/pricing");
    return (await res.json()) as Pricing;
  }
}

/** In-memory account with the same rules as the real service: free pre-check, credits charged at submission,
 *  one free Google index check on day 3 (none for Bing), no automatic refunds. */
export class MockApi implements Api {
  private available = 1240;
  private economy = 5000;
  private jobs = new Map<string, { job: Job; urls: JobUrl[] }>();
  private keys = new Map<string, string>();

  constructor() {
    const seed = this.create({ name: "Weekly backlink batch #14", mode: "standard", urls: Array.from({ length: 12 }, (_, i) => `https://publisher-${i % 4}.example/post-${i + 1}/`) });
    seed.job.created_at = new Date(Date.now() - 5 * 864e5).toISOString();
    seed.urls.forEach((u, i) => {
      if (u.precheck.status !== "passed") return;
      u.index = i % 5 === 0 ? { status: "not_indexed", check: "D3" } : { status: "indexed", check: "D3" };
    });
    this.recount(seed.job.id);
  }

  private reason(url: string): string | null {
    const u = url.toLowerCase();
    if (/localhost|127\.0\.0\.1/.test(u)) return "aup_blocked";
    if (u.includes("404")) return "http_error";
    if (u.includes("noindex")) return "noindex";
    if (u.includes("redirect")) return "redirect";
    return null;
  }

  private create(body: SubmitBody, parent?: string) {
    const id = "job_01MOCK" + createHash("sha1").update(randomUUID()).digest("hex").slice(0, 6).toUpperCase();
    if (!payAllowed(body.mode, body.pay_with)) throw new ApiError(400, "invalid_request", "pay_with must be 'standard' or 'economy'. Economy credits pay for economy, instant and bing jobs; standard URLs paid with Economy credits use mode 'economy'.");
    const pay = body.pay_with ?? defaultPay(body.mode);
    const unit = UNIT[body.mode];
    const valid = body.urls.filter((u) => !this.reason(u));
    if (pay === "economy") {
      if (valid.length * unit > this.economy) throw new ApiError(402, "insufficient_credits", `This job needs ${valid.length * unit} Economy credits; ${this.economy} are available.`);
      this.economy -= valid.length * unit;
    } else {
      if (valid.length * unit > this.available) throw new ApiError(402, "insufficient_credits", `This job needs ${valid.length * unit} credits; ${this.available} are available.`);
      this.available -= valid.length * unit;
    }
    const urls = body.urls.map((url): JobUrl => {
      const r = this.reason(url);
      // URLs with no index check (Bing, paid with Economy credits) are reported as sent straight away in the mock.
      return { url, precheck: { status: r ?? "passed" }, index: { status: r ? "rejected" : body.mode === "bing" || pay === "economy" ? "not_checked" : "pending" }, credits: { state: r ? "none" : "settled", amount: r ? 0 : unit } };
    });
    const job: Job = { id, name: body.name, mode: body.mode, pay_with: pay, index_check: body.mode !== "bing" && pay !== "economy", status: "running", created_at: new Date().toISOString(), parent_id: parent ?? null, credits_per_url: unit,
      counts: { submitted: 0, rejected: 0, valid: 0, indexed: 0, pending: 0, not_indexed: 0, not_checked: 0 }, credits: { model: "charged", held: 0, settled: 0, refunded: 0 } };
    const entry = { job, urls };
    this.jobs.set(id, entry);
    this.recount(id);
    job.rejected = urls.filter((u) => u.precheck.status !== "passed").map((u) => ({ url: u.url, reason: u.precheck.status }));
    return entry;
  }

  private recount(id: string) {
    const e = this.jobs.get(id)!;
    const c = e.job.counts;
    const n = (s: string) => e.urls.filter((u) => u.index.status === s).length;
    c.submitted = e.urls.length;
    c.rejected = n("rejected");
    c.valid = c.submitted - c.rejected;
    c.indexed = n("indexed"); c.pending = n("pending"); c.not_indexed = n("not_indexed"); c.not_checked = n("not_checked");
    e.job.credits.settled = c.valid * UNIT[e.job.mode];
    e.job.status = c.pending ? "running" : "complete";
    const at = noCheck(e.job) ? null : freeCheckAt(new Date(e.job.created_at)).toISOString();
    e.job.final_check_at = at;
    e.job.next_check = c.pending && at ? { key: "D3", label: "Day 3 index check", at } : null;
  }

  private find(id: string) {
    const e = this.jobs.get(id);
    if (!e) throw new ApiError(404, "not_found", `No job ${id}`);
    return e;
  }

  async wallet() { return { available: this.available, held: 0, economy_available: this.economy }; }
  async precheck(urls: string[]) { return { results: urls.map((url) => { const r = this.reason(url); return { url, ok: !r, ...(r ? { reason: r } : {}), http_status: r === "http_error" ? 404 : 200 }; }) }; }
  async submit(body: SubmitBody, key?: string) {
    if (key && this.keys.has(key)) return this.find(this.keys.get(key)!).job;
    const e = this.create(body);
    if (key) this.keys.set(key, e.job.id);
    return e.job;
  }
  async listJobs(q: { status?: string; limit?: number }) {
    const all = [...this.jobs.values()].map((e) => e.job).reverse();
    return { data: all.filter((j) => !q.status || j.status === q.status).slice(0, q.limit ?? 20) };
  }
  async getJob(id: string) { return this.find(id).job; }
  async jobUrls(id: string, q: { status?: UrlStatus; limit?: number }) {
    const urls = this.find(id).urls.filter((u) => !q.status || u.index.status === q.status).slice(0, q.limit ?? 100);
    return { data: urls };
  }
  async rerun(id: string, body: RerunBody) {
    const e = this.find(id);
    const pick = body.scope === "urls" ? e.urls.filter((u) => body.urls?.includes(u.url))
      : body.scope === "refunded" ? e.urls.filter((u) => u.index.status === "not_indexed")
      : body.scope === "rejected" ? e.urls.filter((u) => u.precheck.status !== "passed")
      : e.urls.filter((u) => u.index.status !== "pending");
    if (!pick.length) throw new ApiError(400, "invalid_request", "Nothing to rerun for that scope.");
    // Like the API: the same mode keeps the parent's balance unless pay_with says otherwise.
    const mode = body.mode ?? e.job.mode;
    const pay = body.pay_with ?? (mode === e.job.mode ? e.job.pay_with : undefined);
    return this.create({ name: e.job.name + " · rerun", mode, urls: pick.map((u) => u.url), pay_with: pay }, id).job;
  }
  async checkIndex(body: { job_id?: string; urls?: string[] }) {
    let targets: { url: string; row?: JobUrl }[] = [];
    if (body.job_id) {
      const e = this.find(body.job_id);
      if (e.job.mode === "bing") throw new ApiError(400, "invalid_request", "Bing indexing URLs are not checked.");
      targets = e.urls.filter((u) => u.precheck.status === "passed").map((row) => ({ url: row.url, row }));
    } else {
      targets = (body.urls ?? []).map((url) => ({ url }));
    }
    const cost = Math.ceil(targets.length / 10);
    if (cost > this.available) throw new ApiError(402, "insufficient_credits", `This check costs ${cost} credits; ${this.available} are available.`);
    this.available -= cost;
    const results = targets.map((t) => {
      const indexed = t.row?.index.status === "indexed" || createHash("md5").update(t.url).digest()[0] % 3 === 0;
      if (indexed && t.row && t.row.index.status === "pending") t.row.index = { status: "indexed", check: "on-demand" };
      return { url: t.url, indexed };
    });
    if (body.job_id) this.recount(body.job_id);
    return { cost_credits: cost, results };
  }

  async pricing(): Promise<Pricing> {
    const pack = (code: string, name: string, kind: Pack["kind"], price_usd: string, credits: number, highlight = false): Pack => ({ code, name, kind, price_usd, credits, highlight, max_per_30_days: 0 });
    return {
      data: [
        pack("starter", "Starter", "standard", "9.00", 500), pack("growth", "Growth", "standard", "29.00", 1800, true),
        pack("agency", "Agency", "standard", "99.00", 7000), pack("scale", "Scale", "standard", "299.00", 25000),
        pack("economy-50k", "Economy 50K", "economy", "300.00", 50000), pack("economy-200k", "Economy 200K", "economy", "600.00", 200000, true),
      ],
      rules: { credits_standard: UNIT.standard, credits_instant: UNIT.instant, credits_bing: UNIT.bing, credits_economy: UNIT.economy, check_urls_per_credit: 10 },
    };
  }
}
