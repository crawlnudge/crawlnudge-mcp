#!/usr/bin/env node
/**
 * CrawlNudge MCP server (stdio).
 *
 *   CRAWLNUDGE_API_KEY=cn_live_…  npx -y @crawlnudge/mcp
 *   CRAWLNUDGE_MOCK=1             npx -y @crawlnudge/mcp     # try it without an account
 *
 * The same tools are served over HTTP by http.ts (https://mcp.crawlnudge.com/mcp).
 */
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { Api, HttpApi, MockApi } from "./client.js";
import { buildServer } from "./server.js";

const mock = process.env.CRAWLNUDGE_MOCK === "1";
const key = process.env.CRAWLNUDGE_API_KEY ?? "";
if (!mock && !key) {
  console.error("Set CRAWLNUDGE_API_KEY (create one at https://app.crawlnudge.com/#/api) or CRAWLNUDGE_MOCK=1 to try the server.");
  process.exit(1);
}
const api: Api = mock ? new MockApi() : new HttpApi(key, process.env.CRAWLNUDGE_API_BASE);

await buildServer(api).connect(new StdioServerTransport());
console.error(`crawlnudge MCP server ready${mock ? " (mock account)" : ""}`);
