# syntax=docker/dockerfile:1.4
# Dockerfile for Apollo Discord Bot
# Optimized for fast builds with BuildKit cache mounts

FROM node:26.15.1-alpine

# Install build dependencies for better-sqlite3 + sandbox helper + pnpm in one layer
RUN apk add --no-cache python3 make g++ sqlite-dev linux-headers bubblewrap && \
    npm install -g corepack && corepack enable && corepack prepare pnpm@12.28.0 --activate

WORKDIR /app

ENV NODE_ENV=production

# Copy package files first for better caching
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml* .npmrc* ./

# Install dependencies with BuildKit cache mount for pnpm store
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline

# Copy TypeScript configs, application source, and scripts
COPY tsconfig*.json ./
COPY src ./src
COPY protos ./protos
COPY bin ./bin
COPY scripts ./scripts
COPY plugin-manifest.json ./

# Compile TypeScript to dist/, bundle the CLI, regenerate plugin manifest
RUN pnpm build && pnpm build:cli && pnpm manifest

# Build OS sandbox helper (Landlock + seccomp defense-in-depth)
RUN mkdir -p bin && gcc -O2 -Wall -Wextra -o bin/sandbox-helper src/core/worker/sandbox-helper.c && chmod 0755 bin/sandbox-helper

# Overlay compiled JS files onto src so ESM '.js' imports resolve at runtime
RUN apk add --no-cache tar && cd ./dist && find . -type f -name '*.js' -print0 | tar --null -cf - --files-from=- | tar -xf - -C ../src && apk del tar

# Create directories for persistent data
RUN mkdir -p /app/src/data /app/logs /app/data/plugins && \
    ln -s /app/dist/bin/apollo.js /usr/local/bin/apollo

# Create non-root user for security
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 -G nodejs && \
    chown -R nodejs:nodejs /app

USER nodejs

# Health check - hits real /ready endpoint
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 \
    CMD node -e "const t=process.env.HEALTH_AUTH_TOKEN;const p=Number(process.env.HEALTH_PORT||9090);require('http').get({host:'localhost',port:p,path:'/ready',headers:t?{authorization:'Bearer '+t}:{}},(r)=>{if(r.statusCode!==200)process.exit(1)}).on('error',()=>process.exit(1))" || exit 1

CMD ["node", "dist/index.js"]
