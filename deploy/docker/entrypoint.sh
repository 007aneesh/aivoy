#!/bin/sh
# Selects the aivoy role. See the Dockerfile header for the list.
set -eu

# Some platforms (Render) may replace the image's ENTRYPOINT with their command, so
# that command names this script. Where they append it instead, skip the name.
[ "${1:-}" = aivoy-entrypoint ] && shift

role="${1:-console}"
[ "$#" -gt 0 ] && shift

case "$role" in
  console)
    # The image's HEALTHCHECK reads the port of the role that is running from here.
    echo "${PORT:-3030}" > /tmp/aivoy-port
    cd /app/apps/cloud
    exec node server.js "$@"
    ;;
  runtime)
    echo "${AIVOY_RUNTIME_PORT:-3040}" > /tmp/aivoy-port
    exec node /app/runtime/runtime.mjs "$@"
    ;;
  migrate)
    exec node /app/cli/aivoy.mjs migrate "$@"
    ;;
  doctor)
    exec node /app/cli/aivoy.mjs doctor "$@"
    ;;
  cli)
    exec node /app/cli/aivoy.mjs "$@"
    ;;
  worker)
    echo "${AIVOY_WORKER_PORT:-3050}" > /tmp/aivoy-port
    exec node /app/worker/worker.mjs "$@"
    ;;
  services)
    # Runtime and worker in one container, for hosts where a second always-on
    # service costs money. Applies migrations first, so run one instance only.
    node /app/cli/aivoy.mjs migrate
    echo "${AIVOY_RUNTIME_PORT:-3040}" > /tmp/aivoy-port
    exec node /app/services.mjs
    ;;
  *)
    echo "aivoy: unknown role '$role'. Roles: console, runtime, worker, services, migrate, doctor, cli." >&2
    exit 64
    ;;
esac
