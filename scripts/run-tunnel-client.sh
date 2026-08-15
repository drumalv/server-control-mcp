#!/usr/bin/env bash
set -euo pipefail

: "${CREDENTIALS_DIRECTORY:?systemd credential directory is unavailable}"
credential="$CREDENTIALS_DIRECTORY/control-plane-api-key"
[[ -r "$credential" ]] || { echo "Missing control-plane API key credential." >&2; exit 1; }

export CONTROL_PLANE_API_KEY
CONTROL_PLANE_API_KEY=$(<"$credential")
exec /usr/local/bin/tunnel-client run --profile server-control
