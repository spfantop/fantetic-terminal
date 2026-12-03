FROM node:22 AS builder

WORKDIR /app


# Copy root package files including the lock file
COPY package.json package-lock.json .npmrc ./
COPY build-tools/native-tar ./build-tools/native-tar

# Copy workspace package.json files to ensure npm ci works correctly in monorepo
COPY packages/backend/package.json ./packages/backend/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/frontend/package.json ./packages/frontend/
COPY packages/remote-gateway/package.json ./packages/remote-gateway/
COPY build-tools/apply-patches.js ./build-tools/
COPY packages/remote-gateway/patches ./packages/remote-gateway/patches

RUN npm ci

COPY packages/backend/src ./packages/backend/src
COPY packages/backend/tsconfig.json ./packages/backend/
COPY packages/backend/html-presets ./packages/backend/html-presets
COPY packages/contracts/index.d.ts ./packages/contracts/

RUN npm run build --workspace=@fantetic-terminal/backend


FROM node:22-bookworm-slim

WORKDIR /app

COPY --from=builder /app/packages/backend/dist ./packages/backend/dist

COPY --from=builder /app/packages/backend/src/locales ./packages/backend/dist/locales
COPY --from=builder /app/packages/backend/html-presets ./packages/backend/html-presets

COPY package.json package-lock.json .npmrc ./
COPY build-tools/native-tar ./build-tools/native-tar
COPY packages/backend/package.json ./packages/backend/
COPY packages/contracts/package.json ./packages/contracts/
COPY packages/frontend/package.json ./packages/frontend/
COPY packages/remote-gateway/package.json ./packages/remote-gateway/
COPY build-tools/apply-patches.js ./build-tools/
# Keep compiler installation and removal in one layer. Docker layers are immutable,
# so deleting build dependencies in a later RUN would not reduce the published image.
RUN apt-get update \
    && apt-get upgrade -y \
    && apt-get install -y --no-install-recommends util-linux python3 make g++ openssh-client \
    && npm ci --omit=dev --workspace=@fantetic-terminal/backend \
    && npm cache clean --force \
    && apt-get purge -y --auto-remove python3 make g++ \
    && rm -rf /var/lib/apt/lists/* \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg \
    && rm -rf ./node_modules/esbuild ./node_modules/@esbuild \
    && rm -f ./node_modules/.bin/esbuild

COPY packages/backend/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh


EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=120s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:3001/api/v1/health/ready').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "packages/backend/dist/index.js"]
