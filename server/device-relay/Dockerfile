# Self-host image for the device relay, built from this source. The web
# server's compose.yaml builds it from ../device-relay.
#
# Settings: DEVICE_RELAY_TOKEN_SECRET (required, at least 32 characters, the
# same value the web server has), PORT (default 8080),
# DEVICE_RELAY_MEMORY_BUDGET_BYTES and DEVICE_RELAY_MAX_CONNECTION_AGE_SEC.
# The web server's compose.yaml passes only PORT and the token secret, not
# .env; set the other two under the relay's `environment:` in a Compose
# override file.
# GET /healthz answers `ok` while the relay is running.

# Pinned to the Node.js version this source is built and tested with.
FROM node:24.22.1-alpine AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable pnpm
COPY . .
# Drop anything a local install or build left behind; it may be for another
# platform.
RUN find . -name node_modules -prune -exec rm -rf {} + \
  && rm -rf apps/device-relay/dist \
  && pnpm install --frozen-lockfile --ignore-scripts \
  && node scripts/public-build/device-relay.mjs build

FROM node:24.22.1-alpine AS runtime

ENV NODE_ENV=production
ENV PORT=8080
WORKDIR /app
# The bundle is self-contained; no node_modules are needed at run time.
COPY --from=build /app/apps/device-relay/dist/main.cjs ./dist/main.cjs

USER node
EXPOSE 8080
CMD ["node", "dist/main.cjs"]
