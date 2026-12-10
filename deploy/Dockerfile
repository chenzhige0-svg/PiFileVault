# syntax=docker/dockerfile:1.7

FROM node:22-bookworm AS builder
ENV PNPM_HOME=/pnpm
ENV PATH=$PNPM_HOME:$PATH
RUN corepack enable && corepack prepare pnpm@12.14.0 --activate
WORKDIR /app

# Workspace manifests first so dependency installation caches separately from source edits.
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json vitest.config.ts ./
COPY packages ./packages
COPY extensions ./extensions
COPY workers ./workers
COPY scripts ./scripts
COPY tools ./tools
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM node:22-bookworm AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=builder /app/package.json /app/pnpm-workspace.yaml /app/pnpm-lock.yaml ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/packages ./packages
# node_modules/@pifv/pi-file-tools is a workspace link into extensions/; without
# it the server fails to resolve on boot.
COPY --from=builder /app/extensions ./extensions
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/workers ./workers
COPY deploy ./deploy

RUN chmod +x /app/deploy/entrypoint.sh /app/deploy/reset.sh && mkdir -p /data

# Only Caddy on the compose network reaches this port.
EXPOSE 4317

ENTRYPOINT ["/app/deploy/entrypoint.sh"]
