# Self-host image for the web server, built from this source. compose.yaml
# builds two targets from it: `web` (the server, the scheduler, the memory
# worker and the create-admin command) and `migrate` (database migrations).
#
#   docker build --target web -t unstoppable-code-web .
#   docker build --target migrate -t unstoppable-code-migrate .

# Pinned to the Node.js version this source is built and tested with.
FROM node:24.22.1-slim AS base

WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV CHECKPOINT_DISABLE=1

# OpenSSL for the Prisma schema engine; corepack provides the pinned pnpm.
RUN apt-get update \
  && apt-get install -y --no-install-recommends openssl ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && corepack enable pnpm

# Dependencies, without lifecycle scripts. Native modules (argon2) load from
# the prebuilt binaries their packages ship.
FROM base AS deps

COPY . .
RUN pnpm install --frozen-lockfile --ignore-scripts

# The Next.js standalone server and the worker bundles.
FROM deps AS builder

# Buckets the image optimizer may fetch user images from. Empty: a self-host
# install serves user images from its own storage.
ARG CANOPY_WEB_IMAGE_BUCKETS=
ENV CANOPY_WEB_IMAGE_BUCKETS=$CANOPY_WEB_IMAGE_BUCKETS

RUN node scripts/public-build/web.mjs build

# Database migrations and the curated Blueprint seed. Runs once per start of
# the stack, before the server.
FROM deps AS migrate

ENV NODE_ENV=production
ENV CANOPY_WEB_PROFILE=selfhost
ENV CANOPY_SECRET_FILES_DIR=/run/secrets

# Fetch the schema engine while building, so a migration needs no network.
RUN ./node_modules/.bin/prisma --version \
  && test -x node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x \
  && chmod -R a+rX node_modules/@prisma

COPY --from=builder /app/apps/web/dist/seed-curated-blueprints.cjs apps/web/dist/seed-curated-blueprints.cjs

RUN groupadd --system --gid 1001 migrator \
  && useradd --system --uid 1001 --gid migrator --home-dir /tmp migrator

USER migrator
CMD ["node", "apps/web/docker/migrate.mjs"]

# The web server. The scheduler (`node dist/scheduler.js`), the memory worker
# (`node apps/web/docker/memory-worker.mjs`) and the create-admin command
# (`node dist/selfhost-create-admin.cjs`) run from this image too.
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
# The boot check: start.mjs loads it from ../dist/env-check.mjs.
COPY --from=builder /app/apps/web/dist/env-check.mjs ./apps/web/dist/env-check.mjs
# The worker bundles leave Prisma's runtime package external. The generated
# client is bundled and uses a driver adapter, so no engine binary is needed.
COPY --from=builder /app/node_modules/@prisma/client ./node_modules/@prisma/client
COPY --from=builder /app/node_modules/@prisma/client-runtime-utils ./node_modules/@prisma/client-runtime-utils
# The scheduler and create-admin leave argon2 external: its native binary
# loads from the package's own prebuilds, which a bundle can't carry.
COPY --from=builder /app/node_modules/argon2 ./node_modules/argon2
COPY --from=builder /app/node_modules/@phc/format ./node_modules/@phc/format
COPY --from=builder /app/node_modules/node-gyp-build ./node_modules/node-gyp-build
COPY --from=builder /app/apps/web/docker/database-url.mjs /app/apps/web/docker/start.mjs /app/apps/web/docker/memory-worker.mjs ./apps/web/docker/

# The `local` storage backend's directory, owned by the image user. A new
# named volume mounted here takes this ownership. The server and the workers
# share it.
RUN mkdir -p /var/lib/canopy/storage \
  && chown nextjs:nodejs /var/lib/canopy/storage
ENV CANOPY_STORAGE_LOCAL_DIR=/var/lib/canopy/storage

USER nextjs
EXPOSE 3000

CMD ["node", "apps/web/docker/start.mjs"]
