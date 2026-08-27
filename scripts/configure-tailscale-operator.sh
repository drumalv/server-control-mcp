#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this configurator as root." >&2
  exit 1
fi

: "${TAILSCALE_OAUTH_CLIENT_ID:?Set TAILSCALE_OAUTH_CLIENT_ID to the Kubernetes Operator OAuth client ID}"
: "${TAILSCALE_OAUTH_CLIENT_SECRET:?Set TAILSCALE_OAUTH_CLIENT_SECRET to the Kubernetes Operator OAuth client secret}"

command -v helm >/dev/null
command -v k3s >/dev/null

temporary=$(mktemp -d)
cleanup() {
  rm -rf "$temporary"
}
trap cleanup EXIT

install -m 0600 /dev/null "$temporary/client-id"
install -m 0600 /dev/null "$temporary/client-secret"
printf '%s' "$TAILSCALE_OAUTH_CLIENT_ID" > "$temporary/client-id"
printf '%s' "$TAILSCALE_OAUTH_CLIENT_SECRET" > "$temporary/client-secret"

export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
helm repo add tailscale https://pkgs.tailscale.com/helmcharts --force-update
helm repo update tailscale
helm upgrade --install tailscale-operator tailscale/tailscale-operator \
  --namespace tailscale \
  --create-namespace \
  --set-file oauth.clientId="$temporary/client-id" \
  --set-file oauth.clientSecret="$temporary/client-secret" \
  --wait \
  --timeout 5m

k3s kubectl wait --for=condition=Available deployment/operator --namespace tailscale --timeout=5m
k3s kubectl get ingressclass tailscale >/dev/null
echo "Tailscale Kubernetes Operator is ready. Private service publishing is now available."
