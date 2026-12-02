# syntax=docker/dockerfile:1

# Pinned so the image resolves the same lockfile semantics as local pnpm.
# Build on the host architecture: Turbopack/SWC's native binaries crash under
# QEMU when an arm64 host cross-builds linux/amd64. Only the runtime image has
# to match the target platform; the standalone output is plain JS plus sharp.
FROM --platform=$BUILDPLATFORM node:24-alpine AS base
RUN apk add --no-cache libc6-compat \
    && corepack enable \
    && corepack prepare pnpm@10.26.0 --activate
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
# Both arches: the build runs on the host arch, the runtime image is amd64.
# (Node package arch names, not Docker's BUILDARCH/TARGETARCH values.)
RUN printf 'supportedArchitectures:\n  os: [linux]\n  cpu: [arm64, x64]\n  libc: [musl]\n' >> pnpm-workspace.yaml \
    && pnpm install --frozen-lockfile

# Build the standalone server (see `output: "standalone"` in next.config.ts).
FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
# Route modules construct a Fernet secret at import time, so page-data
# collection needs a syntactically valid key. It is build-only (builder stage)
# and never inlined into the server bundle, so runtime uses the real env value.
RUN FERNET_KEY="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')" \
    pnpm build

# Runtime image: only the traced standalone output, no source or dev deps.
FROM node:24-alpine AS runner
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
RUN addgroup -S nodejs \
    && adduser -S nextjs -G nodejs \
    && mkdir -p /app/data \
    && chown -R nextjs:nodejs /app/data
# Standalone output omits `public` and `.next/static`; copy both in.
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]
