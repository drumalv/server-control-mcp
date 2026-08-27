#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this installer as root." >&2
  exit 1
fi

ROOT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
INSTALL_DIR=/opt/server-control-mcp
NODE_HOME=/opt/server-control-node
CONFIG_DIR=/etc/server-control-mcp
NAMESPACE=server-control-runtime
RUNTIME_IMAGE=server-control-mcp-runtime:local
NODE_VERSION=${NODE_VERSION:-24.14.1}
BUILD_DIR=

cleanup() {
  [[ -z "$BUILD_DIR" ]] || rm -rf "$BUILD_DIR"
}
trap cleanup EXIT

command -v docker >/dev/null
command -v k3s >/dev/null
command -v curl >/dev/null
command -v sha256sum >/dev/null

install_node() {
  local architecture archive temporary checksum
  case $(uname -m) in
    aarch64|arm64) architecture=arm64 ;;
    x86_64|amd64) architecture=x64 ;;
    *) echo "Unsupported Node.js architecture: $(uname -m)" >&2; exit 1 ;;
  esac
  archive="node-v${NODE_VERSION}-linux-${architecture}.tar.xz"
  temporary=$(mktemp -d)
  trap 'rm -rf "$temporary"' RETURN
  curl --fail --location --silent --show-error "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt" -o "$temporary/SHASUMS256.txt"
  curl --fail --location --silent --show-error "https://nodejs.org/dist/v${NODE_VERSION}/${archive}" -o "$temporary/$archive"
  checksum=$(awk -v archive="$archive" '$2 == archive { print $1 }' "$temporary/SHASUMS256.txt")
  [[ -n "$checksum" ]] || { echo "Node.js archive checksum is missing." >&2; exit 1; }
  printf '%s  %s\n' "$checksum" "$temporary/$archive" | sha256sum --check --status
  rm -rf "${NODE_HOME}.new"
  install -d -m 0755 "${NODE_HOME}.new"
  tar -xJf "$temporary/$archive" --strip-components=1 -C "${NODE_HOME}.new"
  rm -rf "$NODE_HOME"
  mv "${NODE_HOME}.new" "$NODE_HOME"
  trap - RETURN
  rm -rf "$temporary"
}

if [[ ! -x "$NODE_HOME/bin/node" ]] || [[ "$($NODE_HOME/bin/node --version)" != "v$NODE_VERSION" ]]; then
  install_node
fi
export PATH="$NODE_HOME/bin:$PATH"

getent group server-control-mcp >/dev/null || groupadd --system server-control-mcp
id server-control-mcp >/dev/null 2>&1 || useradd --system --gid server-control-mcp --home-dir /var/lib/server-control-mcp --shell /usr/sbin/nologin server-control-mcp
getent group server-control-tunnel >/dev/null || groupadd --system server-control-tunnel
id server-control-tunnel >/dev/null 2>&1 || useradd --system --gid server-control-tunnel --home-dir /var/lib/server-control-tunnel --shell /usr/sbin/nologin server-control-tunnel

BUILD_DIR=$(mktemp -d)
cp -a \
  "$ROOT_DIR/package.json" \
  "$ROOT_DIR/package-lock.json" \
  "$ROOT_DIR/tsconfig.json" \
  "$ROOT_DIR/tsconfig.build.json" \
  "$ROOT_DIR/eslint.config.js" \
  "$ROOT_DIR/vitest.config.ts" \
  "$ROOT_DIR/src" \
  "$ROOT_DIR/test" \
  "$BUILD_DIR/"
cd "$BUILD_DIR"
npm ci
npm run check
npm run build
cd "$ROOT_DIR"
docker build -t "$RUNTIME_IMAGE" -f images/runtime/Dockerfile .
docker save "$RUNTIME_IMAGE" | k3s ctr images import -
k3s kubectl apply -f deploy/kubernetes/runtime.yaml

install -d -m 0755 "$INSTALL_DIR"
rm -rf "$INSTALL_DIR/dist" "$INSTALL_DIR/node_modules"
cp -a "$BUILD_DIR/dist" package.json package-lock.json "$INSTALL_DIR/"
npm ci --omit=dev --prefix "$INSTALL_DIR"

install -d -m 0750 -o root -g server-control-mcp "$CONFIG_DIR"
if [[ ! -e "$CONFIG_DIR/setup-token" ]]; then
  install -m 0600 /dev/null "$CONFIG_DIR/setup-token"
fi
if [[ ! -s "$CONFIG_DIR/setup-token" ]]; then
  openssl rand -base64 32 > "$CONFIG_DIR/setup-token"
fi

for _ in $(seq 1 30); do
  TOKEN=$(k3s kubectl -n "$NAMESPACE" get secret server-control-mcp-token -o jsonpath='{.data.token}' 2>/dev/null || true)
  CA=$(k3s kubectl -n "$NAMESPACE" get secret server-control-mcp-token -o jsonpath='{.data.ca\.crt}' 2>/dev/null || true)
  [[ -n "$TOKEN" && -n "$CA" ]] && break
  sleep 1
done
if [[ -z ${TOKEN:-} || -z ${CA:-} ]]; then
  echo "ServiceAccount token secret did not become ready." >&2
  exit 1
fi
TOKEN=$(printf '%s' "$TOKEN" | base64 -d)
cat > "$CONFIG_DIR/kubeconfig" <<EOF
apiVersion: v1
kind: Config
clusters:
  - name: local-k3s
    cluster:
      server: https://127.0.0.1:6443
      certificate-authority-data: $CA
users:
  - name: server-control-mcp
    user:
      token: $TOKEN
contexts:
  - name: server-control
    context:
      cluster: local-k3s
      namespace: $NAMESPACE
      user: server-control-mcp
current-context: server-control
EOF
chown root:server-control-mcp "$CONFIG_DIR/kubeconfig"
chmod 0640 "$CONFIG_DIR/kubeconfig"

GID=$(getent group server-control-mcp | cut -d: -f3)
touch "$CONFIG_DIR/broker.env" "$CONFIG_DIR/mcp.env"
ensure_env() {
  local file=$1 key=$2 value=$3
  grep -q "^${key}=" "$file" || printf '%s=%s\n' "$key" "$value" >> "$file"
}
ensure_env "$CONFIG_DIR/broker.env" SCM_SOCKET_GID "$GID"
ensure_env "$CONFIG_DIR/broker.env" SCM_ADMIN_SOCKET /run/server-control-mcp/admin.sock
ensure_env "$CONFIG_DIR/broker.env" SCM_BROKER_DB /var/lib/server-control-mcp/broker.db
ensure_env "$CONFIG_DIR/broker.env" SCM_AUDIT_LOG /var/log/server-control-mcp/audit.jsonl
ensure_env "$CONFIG_DIR/broker.env" SCM_PANEL_HOST 127.0.0.1
ensure_env "$CONFIG_DIR/broker.env" SCM_PANEL_PORT 39092
ensure_env "$CONFIG_DIR/broker.env" SCM_RP_ID localhost
ensure_env "$CONFIG_DIR/broker.env" SCM_APPROVAL_ORIGIN http://localhost:39092
ensure_env "$CONFIG_DIR/mcp.env" KUBECONFIG "$CONFIG_DIR/kubeconfig"
ensure_env "$CONFIG_DIR/mcp.env" SCM_HOST 127.0.0.1
ensure_env "$CONFIG_DIR/mcp.env" SCM_PORT 39090
ensure_env "$CONFIG_DIR/mcp.env" SCM_NAMESPACE "$NAMESPACE"
ensure_env "$CONFIG_DIR/mcp.env" SCM_RUNTIME_IMAGE "$RUNTIME_IMAGE"
ensure_env "$CONFIG_DIR/mcp.env" SCM_DEFAULT_CPU 500m
ensure_env "$CONFIG_DIR/mcp.env" SCM_ADMIN_SOCKET /run/server-control-mcp/admin.sock
ensure_env "$CONFIG_DIR/mcp.env" SCM_TAILSCALE_NAMESPACE tailscale
chmod 0640 "$CONFIG_DIR/broker.env" "$CONFIG_DIR/mcp.env"
chown root:server-control-mcp "$CONFIG_DIR/broker.env" "$CONFIG_DIR/mcp.env"

install -m 0644 deploy/systemd/server-control-broker.service /etc/systemd/system/
install -m 0644 deploy/systemd/server-control-mcp.service /etc/systemd/system/
install -m 0644 deploy/systemd/server-control-tunnel.service /etc/systemd/system/
install -d -m 0755 /usr/local/libexec
install -m 0755 scripts/run-tunnel-client.sh /usr/local/libexec/server-control-mcp-tunnel
systemctl daemon-reload
systemctl enable server-control-broker.service server-control-mcp.service
systemctl restart server-control-broker.service server-control-mcp.service

for _ in $(seq 1 30); do
  if curl --fail --silent "http://127.0.0.1:39090/healthz" >/dev/null; then
    break
  fi
  sleep 1
done
curl --fail --silent --show-error "http://127.0.0.1:39090/healthz" >/dev/null

echo "Installed. MCP health: http://127.0.0.1:39090/healthz"
echo "Approval panel: configure Tailscale HTTPS before enrolling the passkey"
echo "Service publishing: configure the Tailscale Kubernetes Operator before publishing services"
echo "One-time setup token: $CONFIG_DIR/setup-token"
