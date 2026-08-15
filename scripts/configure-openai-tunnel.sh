#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this script as root." >&2
  exit 1
fi
if [[ $# -ne 1 || ! $1 =~ ^tunnel_[A-Za-z0-9]+$ ]]; then
  echo "Usage: sudo $0 tunnel_..." >&2
  exit 1
fi
command -v tunnel-client >/dev/null || { echo "Install tunnel-client first." >&2; exit 1; }
id server-control-tunnel >/dev/null 2>&1 || { echo "Run scripts/install.sh first." >&2; exit 1; }

tunnel_id=$1
home=/var/lib/server-control-tunnel
credential=/etc/server-control-mcp/control-plane-api-key
read -r -s -p "OpenAI tunnel runtime API key: " api_key
printf '\n'
[[ -n "$api_key" ]] || { echo "The runtime API key cannot be empty." >&2; exit 1; }

install -d -m 0700 -o server-control-tunnel -g server-control-tunnel "$home"
runuser -u server-control-tunnel -- env \
  HOME="$home" \
  CONTROL_PLANE_API_KEY="$api_key" \
  /usr/local/bin/tunnel-client init \
    --force \
    --sample sample_mcp_remote_no_auth \
    --profile server-control \
    --tunnel-id "$tunnel_id" \
    --mcp-server-url http://127.0.0.1:39090/mcp \
    --health-listen-addr 127.0.0.1:39091

install -m 0600 -o root -g root /dev/null "$credential"
printf '%s' "$api_key" > "$credential"
runuser -u server-control-tunnel -- env \
  HOME="$home" \
  CONTROL_PLANE_API_KEY="$api_key" \
  /usr/local/bin/tunnel-client doctor --profile server-control --explain
unset api_key

systemctl enable --now server-control-tunnel.service
echo "Tunnel configured. Check: curl http://127.0.0.1:39091/readyz"
