# syntax=docker/dockerfile:1
# foundryvtt-mcp native Streamable HTTP on :8000 (/mcp): many MCP sessions share one Foundry socket
FROM oven/bun:1 AS build
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN bun run build
RUN rm -rf node_modules && bun install --frozen-lockfile --production --ignore-scripts

FROM node:24-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 8000
ENV MCP_TRANSPORT=http MCP_HTTP_PORT=8000 MCP_HTTP_PATH=/mcp MCP_SESSION_TIMEOUT_MS=900000 FOUNDRY_WORLD_POLL_MS=30000
CMD ["node", "/app/dist/index.js"]
