FROM node:24.22.1-alpine AS build

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable pnpm
COPY . .
RUN find . -name node_modules -prune -exec rm -rf {} + \
  && rm -rf apps/device-relay/dist \
  && pnpm install --frozen-lockfile --ignore-scripts \
  && node scripts/public-build/device-relay.mjs build

FROM node:24.22.1-alpine AS runtime

ENV NODE_ENV=production
ENV PORT=8080
WORKDIR /app
COPY --from=build /app/apps/device-relay/dist/main.cjs ./dist/main.cjs

USER node
EXPOSE 8080
CMD ["node", "dist/main.cjs"]
