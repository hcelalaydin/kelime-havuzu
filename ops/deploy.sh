#!/bin/bash
# Install one release on the server and switch to it. Run as root:
#   sudo bash deploy.sh <short-commit>
# Expects kelime-havuzu-<short-commit>.tar.gz (git archive) next to this script.
set -euo pipefail

version=${1:?usage: deploy.sh <short-commit>}
[[ $version =~ ^[0-9a-f]{7,40}$ ]] || { echo "Invalid version: $version" >&2; exit 1; }
[[ $EUID -eq 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }

root=/opt/kelime-havuzu
archive="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/kelime-havuzu-$version.tar.gz"
release=$root/releases/$version
previous=$(readlink -f "$root/current")
export PATH="$root/node/bin:$PATH"
umask 022

healthy() {
  for _ in $(seq 1 20); do
    curl -fsS --max-time 2 http://127.0.0.1:3000/healthz >/dev/null 2>&1 && return 0
    sleep 1
  done
  return 1
}
activate() {
  ln -sfn "$1" "$root/current.new"
  mv -T "$root/current.new" "$root/current"
  systemctl restart kelime-havuzu
}

if [[ ! -d $release ]]; then
  staging=$(mktemp -d "$root/releases/.staging.XXXXXX")
  trap 'rm -rf "$staging"' EXIT
  tar -xzf "$archive" -C "$staging" --no-same-owner
  (cd "$staging" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)
  chown -R root:root "$staging"
  chmod 755 "$staging"
  mv -T "$staging" "$release"
fi

activate "$release"
if healthy; then
  rm -f "$root/frontend-version" # Marker of an old front-end-only hotfix.
  echo "OK: kelime-havuzu $version is live (previous: $(basename "$previous"))"
else
  echo "Health check failed, returning to $(basename "$previous")" >&2
  journalctl -u kelime-havuzu -n 30 --no-pager >&2 || true
  activate "$previous"
  healthy && echo 'Previous release is running again.' >&2
  exit 1
fi
