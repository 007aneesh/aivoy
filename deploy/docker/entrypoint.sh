#!/bin/sh
# Selects the aivoy role. See the Dockerfile header for the list.
set -eu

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
    echo "aivoy: the '$role' role arrives in a later v2 milestone (see docs/architecture/v2.md §22)." >&2
    exit 64
    ;;
  *)
    echo "aivoy: unknown role '$role'. Roles: console, runtime, migrate, doctor, cli." >&2
    exit 64
    ;;
esac
