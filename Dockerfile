# Stage 1: Install production dependencies cleanly
FROM node:24.24.0-alpine3.25@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/api/package.json packages/api/
COPY packages/common/package.json packages/common/
COPY packages/worker/package.json packages/worker/
COPY packages/dashboard/package.json packages/dashboard/
COPY packages/simulator/package.json packages/simulator/

RUN npm ci --omit=dev && \
    mkdir -p /app/packages/api/node_modules /app/packages/common/node_modules /app/packages/worker/node_modules

# Stage 2: Production runtime (single-container API + Worker for 512 MB free-tier)
FROM node:24.24.0-alpine3.25@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runner
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /opt/yarn* /usr/local/bin/yarn /usr/local/bin/yarnpkg
WORKDIR /app
ENV NODE_ENV=production

COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/api/node_modules ./packages/api/node_modules
COPY --from=deps /app/packages/common/node_modules ./packages/common/node_modules
COPY --from=deps /app/packages/worker/node_modules ./packages/worker/node_modules

COPY package.json start-cloud.js ./
COPY packages/api/package.json ./packages/api/
COPY packages/api/src ./packages/api/src
COPY packages/common/package.json ./packages/common/
COPY packages/common/src ./packages/common/src
COPY packages/worker/package.json ./packages/worker/
COPY packages/worker/src ./packages/worker/src
COPY infra/seed ./infra/seed

RUN chown -R node:node /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "start-cloud.js"]
