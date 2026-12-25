# syntax=docker/dockerfile:1.7
#
# One image for every aivoy role. Pick the role with the first argument:
#   docker run aivoy console     Next.js console on :3030; /embed/v1/* forwards to the runtime
#   docker run aivoy runtime     chat runtime (v2 API, v1 embed API) on :3040
#   docker run aivoy worker      background jobs: ingests documents, crawls websites
#   docker run aivoy services    migrate, then runtime and worker together, for small deployments
#   docker run aivoy migrate     apply database migrations, then exit
#   docker run aivoy doctor      check configuration and dependencies
#   docker run aivoy cli <args>  any `aivoy` CLI command
#
# NEXT_PUBLIC_* values are compiled into the console's browser bundle, so they
# are build arguments. Everything else is read at runtime from the environment.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-alpine AS base
RUN apk add --no-cache libc6-compat
ENV PNPM_HOME=/pnpm PATH=/pnpm:$PATH NEXT_TELEMETRY_DISABLED=1
RUN corepack enable
WORKDIR /repo

FROM base AS build
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile
ARG NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY
ARG NEXT_PUBLIC_APP_URL=http://localhost:3030
ARG NEXT_PUBLIC_CLERK_SIGN_IN_URL=/sign-in
ARG NEXT_PUBLIC_CLERK_SIGN_UP_URL=/sign-up
ARG NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL=/dashboard
ARG NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL=/dashboard
ENV NEXT_OUTPUT=standalone \
    NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY=$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY \
    NEXT_PUBLIC_APP_URL=$NEXT_PUBLIC_APP_URL \
    NEXT_PUBLIC_CLERK_SIGN_IN_URL=$NEXT_PUBLIC_CLERK_SIGN_IN_URL \
    NEXT_PUBLIC_CLERK_SIGN_UP_URL=$NEXT_PUBLIC_CLERK_SIGN_UP_URL \
    NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL=$NEXT_PUBLIC_CLERK_AFTER_SIGN_IN_URL \
    NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL=$NEXT_PUBLIC_CLERK_AFTER_SIGN_UP_URL
RUN test -n "$NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY" || (echo "Build arg NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY is required" && exit 1)
RUN pnpm turbo run build --filter=@aivoy/cloud --filter=@aivoy/cli --filter=@aivoy/runtime --filter=@aivoy/worker

FROM node:${NODE_VERSION}-alpine AS runner
RUN apk add --no-cache libc6-compat tini \
 && addgroup -S -g 1001 aivoy && adduser -S -u 1001 -G aivoy aivoy
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3030 \
    HOSTNAME=0.0.0.0 \
    AIVOY_MIGRATIONS_DIR=/app/migrations \
    AIVOY_IN_CONTAINER=1
COPY --from=build --chown=aivoy:aivoy /repo/apps/cloud/.next/standalone ./
COPY --from=build --chown=aivoy:aivoy /repo/apps/cloud/.next/static ./apps/cloud/.next/static
COPY --from=build --chown=aivoy:aivoy /repo/apps/cloud/public ./apps/cloud/public
COPY --from=build --chown=aivoy:aivoy /repo/apps/cli/dist/aivoy.mjs ./cli/aivoy.mjs
COPY --from=build --chown=aivoy:aivoy /repo/apps/runtime/dist/runtime.mjs ./runtime/runtime.mjs
COPY --from=build --chown=aivoy:aivoy /repo/apps/worker/dist ./worker
COPY --from=build --chown=aivoy:aivoy /repo/packages/db/migrations ./migrations
COPY --chown=aivoy:aivoy deploy/docker/services.mjs ./services.mjs
COPY --chmod=0755 deploy/docker/entrypoint.sh /usr/local/bin/aivoy-entrypoint
USER aivoy
EXPOSE 3030 3040
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:$(cat /tmp/aivoy-port 2>/dev/null || echo "$PORT")/api/live" >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--", "aivoy-entrypoint"]
CMD ["console"]
