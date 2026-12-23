# Stage 1: Build Dependencies
FROM node:22-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY server/package*.json ./server/
RUN cd server && npm ci
COPY . .
ARG GIT_COMMIT=dev
ENV GIT_COMMIT=${GIT_COMMIT}
RUN npm run build

# Stage 2: Final Distroless Image
FROM gcr.io/distroless/nodejs22-debian12
WORKDIR /app

# The server runs entirely from server/node_modules (copied with ./server).
# Root client dependencies are build-time only and never shipped.
COPY --from=build /app/dist ./dist
COPY --from=build /app/server ./server
COPY package.json ./

ENV DATA_DIR=/app/data
ENV NODE_ENV=production
ENV PORT=1610

EXPOSE 1610

CMD ["server/index.js"]
