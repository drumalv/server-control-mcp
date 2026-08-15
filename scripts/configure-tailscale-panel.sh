#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this script as root." >&2
  exit 1
fi
if ! tailscale status >/dev/null 2>&1; then
  echo "Tailscale is not logged in. Run: tailscale up" >&2
  exit 1
fi

DNS_NAME=$(tailscale status --json | jq -r '.Self.DNSName | sub("\\.$"; "")')
if [[ -z "$DNS_NAME" || "$DNS_NAME" == "null" ]]; then
  echo "This node has no Tailscale DNS name." >&2
  exit 1
fi

sed -i "s|^SCM_RP_ID=.*|SCM_RP_ID=$DNS_NAME|; s|^SCM_APPROVAL_ORIGIN=.*|SCM_APPROVAL_ORIGIN=https://$DNS_NAME|" /etc/server-control-mcp/broker.env
systemctl restart server-control-broker.service
tailscale serve --yes --bg --https=443 http://127.0.0.1:39092
echo "Approval panel: https://$DNS_NAME"
