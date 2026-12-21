# CrawlNudge MCP server

[![npm](https://img.shields.io/npm/v/@crawlnudge/mcp)](https://www.npmjs.com/package/@crawlnudge/mcp)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

MCP server for [CrawlNudge](https://crawlnudge.com): let Claude, Cursor or any MCP client submit URLs, check Google index status and rerun URLs that weren't indexed. Uses your CrawlNudge API key and credits. Credits are charged when a job is created (no automatic refunds); Standard and Instant URLs get a free Google index check on day 3.

## Get an API key

1. [Create a CrawlNudge account](https://app.crawlnudge.com/signup).
2. Open API keys in the app and create a key (`cn_live_…`).
3. Add credits on the [pricing page](https://crawlnudge.com/pricing), or start in mock mode (below) without an account.

## Install

Claude Code:

```bash
claude mcp add crawlnudge --env CRAWLNUDGE_API_KEY=cn_live_… -- npx -y @crawlnudge/mcp
```

Claude Desktop (`claude_desktop_config.json`) or Cursor (`~/.cursor/mcp.json`):

```json
{ "mcpServers": { "crawlnudge": { "command": "npx", "args": ["-y", "@crawlnudge/mcp"], "env": { "CRAWLNUDGE_API_KEY": "cn_live_…" } } } }
```

Try it without an account: set `CRAWLNUDGE_MOCK=1` instead of the key.

Docker:

```bash
docker build -t crawlnudge-mcp .
docker run -i --rm -e CRAWLNUDGE_API_KEY=cn_live_… crawlnudge-mcp
```

## Tools

| Tool | Credits | What it does |
|---|---|---|
| `get_wallet` | free | Available credits |
| `estimate_cost` | free | Maximum charge for N URLs in a mode (no API call) |
| `precheck_urls` | free | Status, noindex, robots.txt, canonical for up to 50 URLs |
| `submit_urls` | the mode's price per URL that passes the pre-check | Creates a job (`standard`, `instant`, `bing` or `economy`); charged at submission (Economy from the separate Economy balance). `pay_with: "economy"` pays `instant` or `bing` jobs from the Economy balance too, same credits per URL, no day 3 check |
| `list_jobs`, `get_job`, `get_job_urls` | free | Job and per-URL status |
| `rerun_job` | like `submit_urls` | New job from not-indexed, rejected, all or listed URLs |
| `check_index` | 1 per 10 URLs | On-demand Google index check (not for Bing jobs; works on jobs paid with Economy credits) |

Tools that spend credits are not marked read-only, so clients ask before running them.

## Develop

```bash
npm install
npm run build
npm test        # stdio smoke test against the mock account
```

`CRAWLNUDGE_API_BASE` points the server at another API base (staging).

`node test/live.mjs < keyfile` runs a short check against the live API with a real key read from stdin (it costs 1 credit).

## Links

- [MCP setup docs](https://crawlnudge.com/docs#mcp)
- [CrawlNudge API docs](https://crawlnudge.com/docs)
- [Pricing](https://crawlnudge.com/pricing)
- [Guides on getting pages indexed](https://crawlnudge.com/guides)
- Support: [crawlnudge.com/contact](https://crawlnudge.com/contact) or support@crawlnudge.com

## License

[MIT](LICENSE)
