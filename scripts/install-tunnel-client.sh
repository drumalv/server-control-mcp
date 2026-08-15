#!/usr/bin/env bash
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Run this installer as root." >&2
  exit 1
fi

for command in curl jq sha256sum; do
  command -v "$command" >/dev/null || { echo "Missing required command: $command" >&2; exit 1; }
done
if command -v unzip >/dev/null; then
  unzip_command=(unzip -q)
elif command -v busybox >/dev/null && busybox --list | grep -qx unzip; then
  unzip_command=(busybox unzip -q)
else
  echo "Missing required command: unzip (standalone or BusyBox)" >&2
  exit 1
fi

case $(uname -m) in
  aarch64|arm64) architecture=arm64 ;;
  x86_64|amd64) architecture=amd64 ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac

temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT
release=$(curl --fail --silent --show-error --location https://api.github.com/repos/openai/tunnel-client/releases/latest)
tag=$(jq -er '.tag_name' <<<"$release")
archive="tunnel-client-${tag}-linux-${architecture}.zip"
base_url="https://github.com/openai/tunnel-client/releases/download/${tag}"

curl --fail --silent --show-error --location "$base_url/SHA256SUMS.txt" -o "$temporary/SHA256SUMS.txt"
curl --fail --silent --show-error --location "$base_url/$archive" -o "$temporary/$archive"
expected=$(awk -v archive="$archive" '$2 == archive || $2 == "*" archive { print $1 }' "$temporary/SHA256SUMS.txt")
[[ -n "$expected" ]] || { echo "No checksum published for $archive" >&2; exit 1; }
printf '%s  %s\n' "$expected" "$temporary/$archive" | sha256sum --check --status

mkdir "$temporary/unpacked"
"${unzip_command[@]}" "$temporary/$archive" -d "$temporary/unpacked"
binary=$(find "$temporary/unpacked" -type f -name tunnel-client -print -quit)
[[ -n "$binary" ]] || { echo "The release archive does not contain tunnel-client." >&2; exit 1; }
install -m 0755 "$binary" /usr/local/bin/tunnel-client

echo "Installed $(tunnel-client version 2>/dev/null || tunnel-client --version) from $tag with a verified checksum."
