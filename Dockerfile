# syntax=docker/dockerfile:1

ARG NODE_VERSION=22-bookworm-slim
ARG PNPM_VERSION=12.6.0

# Official multi-arch pnpm 12 binary (avoids Node 22 bundled Corepack bin/pnpm.cjs mismatch).
FROM ghcr.io/pnpm/pnpm:${PNPM_VERSION} AS pnpm-bin

FROM node:${NODE_VERSION} AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
WORKDIR /app

FROM base AS deps
# Native build toolchain only in the dependency/build stages for better-sqlite3 (amd64 + arm64).
RUN apt-get update \
	&& apt-get install -y --no-install-recommends python3 make g++ \
	&& rm -rf /var/lib/apt/lists/*
COPY --from=pnpm-bin /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do \
		if [ -e "/opt/pnpm/$bin" ]; then ln -sf "/opt/pnpm/$bin" "/usr/local/bin/$bin"; fi; \
	done \
	&& pnpm --version
COPY .npmrc package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY vendor ./vendor
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
	pnpm install --frozen-lockfile

FROM deps AS builder
COPY components.json tsconfig.json tsr.config.json vite.config.ts ./
COPY public ./public
COPY src ./src
ENV NODE_ENV=production
RUN pnpm build

FROM node:${NODE_VERSION} AS runner
LABEL org.opencontainers.image.title="Ancharr" \
	org.opencontainers.image.description="AI-native homelab and *arr media command hub" \
	org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"

WORKDIR /app
# Bind 0.0.0.0 inside the container namespace so Docker loopback publishing (127.0.0.1:3077:3077)
# forwards host-loopback requests in; compose.yaml keeps host exposure strictly on 127.0.0.1.
ENV NODE_ENV=production \
	NITRO_HOST=0.0.0.0 \
	NITRO_PORT=3077 \
	PORT=3077 \
	DATABASE_URL=/data/ancharr.db \
	ANCHARR_KB_DIR=/kb

RUN mkdir -p /data /kb \
	&& chown -R node:node /app /data /kb \
	&& chmod 700 /data /kb

# Nitro node-server output is self-contained (includes traced better-sqlite3 native addon).
COPY --from=builder --chown=node:node /app/.output /app/.output
# Ship required license and third-party attribution notices in the distributed image.
COPY --chown=node:node LICENSE THIRD_PARTY_NOTICES.md /app/

USER node
EXPOSE 3077
VOLUME ["/data", "/kb"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
	CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3077) + '/api/health').then(async (r) => { if (!r.ok) process.exit(1); const b = await r.json(); if (b?.status !== 'ok') process.exit(1); }).catch(() => process.exit(1))"]

CMD ["node", ".output/server/index.mjs"]
