#!/bin/sh
# Selects the aivoy role. See the Dockerfile header for the list.
set -eu

role="${1:-console}"
[ "$#" -gt 0 ] && shift

case "$role" in
  console)
    cd /app/apps/cloud
    exec node server.js "$@"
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
  runtime|worker)
    echo "aivoy: the '$role' role arrives in a later v2 milestone (see docs/architecture/v2.md §22)." >&2
    exit 64
    ;;
  *)
    echo "aivoy: unknown role '$role'. Roles: console, migrate, doctor, cli." >&2
    exit 64
    ;;
esac
