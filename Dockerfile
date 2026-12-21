# CrawlNudge MCP server (stdio).
#   docker build -t crawlnudge-mcp .
#   docker run -i --rm -e CRAWLNUDGE_API_KEY=cn_live_… crawlnudge-mcp
#   docker run -i --rm -e CRAWLNUDGE_MOCK=1 crawlnudge-mcp     # no account needed

FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
ENTRYPOINT ["node", "dist/index.js"]
