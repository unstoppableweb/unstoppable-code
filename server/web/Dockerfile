FROM node:24.22.1-slim AS base

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV CHECKPOINT_DISABLE=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable pnpm

FROM base AS deps

COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts

FROM deps AS builder

ARG CANOPY_WEB_IMAGE_BUCKETS=
ENV CANOPY_WEB_IMAGE_BUCKETS=$CANOPY_WEB_IMAGE_BUCKETS

RUN node scripts/public-build/web.mjs build

FROM deps AS migrate

ENV NODE_ENV=production
ENV CANOPY_WEB_PROFILE=selfhost
ENV CANOPY_SECRET_FILES_DIR=/run/secrets

RUN ./node_modules/.bin/prisma --version \
  && test -x node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x \
  && chmod -R a+rX node_modules/@prisma

COPY --from=builder /app/apps/web/dist/seed-curated-blueprints.cjs apps/web/dist/seed-curated-blueprints.cjs

RUN groupadd --system --gid 1001 migrator \
  && useradd --system --uid 1001 --gid migrator --home-dir /tmp migrator

USER migrator
CMD ["node", "apps/web/docker/migrate.mjs"]

FROM base AS web

ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
ENV CANOPY_WEB_PROFILE=selfhost
ENV CANOPY_SECRET_FILES_DIR=/run/secrets

RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs nextjs

COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=builder /app/apps/web/public ./apps/web/public
COPY --from=builder /app/apps/web/dist/scheduler.js ./dist/scheduler.js
COPY --from=builder /app/apps/web/dist/memory-worker.js ./dist/memory-worker.js
COPY --from=builder /app/apps/web/dist/selfhost-create-admin.cjs ./dist/selfhost-create-admin.cjs
COPY --from=builder /app/apps/web/dist/env-check.mjs ./apps/web/dist/env-check.mjs
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=builder /app/node_modules/@prisma/client-runtime-utils ./node_modules/@prisma/client-runtime-utils
COPY --from=builder /app/node_modules/argon2 ./node_modules/argon2
COPY --from=builder /app/node_modules/@phc/format ./node_modules/@phc/format
COPY --from=builder /app/node_modules/node-gyp-build ./node_modules/node-gyp-build
COPY --from=builder /app/apps/web/docker/database-url.mjs /app/apps/web/docker/start.mjs /app/apps/web/docker/memory-worker.mjs ./apps/web/docker/

RUN mkdir -p /var/lib/canopy/storage \
  && chown nextjs:nodejs /var/lib/canopy/storage
ENV CANOPY_STORAGE_LOCAL_DIR=/var/lib/canopy/storage

USER nextjs
EXPOSE 3000

CMD ["node", "apps/web/docker/start.mjs"]
