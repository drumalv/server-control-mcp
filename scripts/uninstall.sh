#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this uninstaller as root." >&2
  exit 1
fi

systemctl disable --now server-control-tunnel.service server-control-mcp.service server-control-broker.service 2>/dev/null || true
rm -f /etc/systemd/system/server-control-{tunnel,mcp,broker}.service
rm -f /usr/local/libexec/server-control-mcp-tunnel
systemctl daemon-reload

if [[ ${1:-} == "--purge" ]]; then
  k3s kubectl delete namespace server-control-runtime --ignore-not-found
  rm -rf /opt/server-control-mcp /opt/server-control-node /etc/server-control-mcp /var/lib/server-control-mcp /var/log/server-control-mcp /var/lib/server-control-tunnel
  userdel server-control-mcp 2>/dev/null || true
  userdel server-control-tunnel 2>/dev/null || true
  groupdel server-control-mcp 2>/dev/null || true
  groupdel server-control-tunnel 2>/dev/null || true
else
  echo "Configuration, state, and project data were preserved. Use --purge to delete them."
fi
