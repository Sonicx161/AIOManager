# syntax=docker/dockerfile:1

# Client stage: plain local builds produce dist here; CI overrides this stage
# with a prebuilt context via --build-context client=... so Vite runs once.
FROM node:22-slim AS client
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY . .
ARG GIT_COMMIT=dev
ENV GIT_COMMIT=${GIT_COMMIT}
ENV CI=true
RUN npm run build

# Server stage: native deps are arch specific and stay per-arch.
# better-sqlite3 ships node-v127 linux-x64/arm64 prebuilds, so no compilers needed.
FROM node:22-slim AS server-build
WORKDIR /app
COPY server/package*.json ./server/
RUN --mount=type=cache,target=/root/.npm sh -c 'cd server && npm ci'

# Final Distroless Image
FROM gcr.io/distroless/nodejs22-debian12
WORKDIR /app

# The server runs entirely from server/node_modules.
# Root client dependencies are build-time only and never shipped.
COPY --from=server-build /app/server/node_modules ./server/node_modules
COPY server ./server
COPY --from=client /app/dist ./dist
COPY package.json ./

ENV DATA_DIR=/app/data
ENV NODE_ENV=production
ENV PORT=1610

EXPOSE 1610

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["/nodejs/bin/node", "server/healthcheck.js"]

CMD ["server/index.js"]
