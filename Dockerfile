FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /build
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts/build-bundle.mjs ./scripts/
COPY README.md LICENSE .env.example ./
COPY docs ./docs
RUN npm pack --pack-destination /tmp
RUN mkdir /runtime && cp package-lock.json /runtime/ && cd /runtime && npm init -y >/dev/null \
 && npm install --omit=dev --no-audit --no-fund /tmp/edgaralochi-yada-*.tgz better-sqlite3@13.0.3

FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /runtime/ ./
COPY deploy/server.mjs ./server.mjs
RUN mkdir /data && chown node:node /data
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]
