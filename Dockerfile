FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --prefer-offline --maxsockets=6 --no-audit --no-fund

FROM dependencies AS build
# Only files named in .dockerignore enter the public source archive.
COPY . .
ARG CHECK_RELEASE=0
RUN npm run build \
 && if [ "$CHECK_RELEASE" = "1" ]; then node --test tests/release.test.ts tests/diagnostics.test.ts tests/auth.test.ts tests/demo-links.test.ts tests/demo-access.test.ts tests/demo-sharing.test.ts; fi \
 && npm prune --omit=dev --offline --no-audit --no-fund

FROM node:24-bookworm-slim AS base
ARG DEBIAN_MIRROR=deb.debian.org
RUN sed -i "s/deb.debian.org/${DEBIAN_MIRROR}/g" /etc/apt/sources.list.d/debian.sources \
 && apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
 && rm -r /var/lib/apt/lists/* && mkdir /data && chown node:node /data
WORKDIR /app
FROM base AS runtime
ENV NODE_ENV=production DATA_DIR=/data HOST=0.0.0.0 PORT=3278
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/dist dist
COPY package.json LICENSE ./
COPY server server
COPY shared shared
COPY samples samples
USER node
ARG CHECK_RELEASE=0
RUN --mount=type=bind,from=build,source=/app/tests,target=/app/tests \
    if [ "$CHECK_RELEASE" = "1" ]; then node --test tests/demo-upload.test.ts; fi
EXPOSE 3278
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD node -e "fetch('http://127.0.0.1:3278/api/health').then(r=>{if(!r.ok)process.exit(1)})"
CMD ["node","server/index.ts"]

