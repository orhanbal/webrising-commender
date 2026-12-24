#!/usr/bin/env bash
# WECOMMANDER test environments (sandboxes) for Linux.
# Usage (on the machine, as its owner):
#   curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash
#   curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash -s -- --storage /data
#   curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash -s -- disable   # keeps sandboxes
#   curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash -s -- purge     # removes them
# Downloads the sandbox kit (wecommander-sandboxd and install-linux-sandbox.sh)
# for this processor from the fixed release sandbox-latest, checks it against
# the release's SHA256SUMS.txt and runs install-linux-sandbox.sh. The agent
# never runs this by itself. Ubuntu 24.04, Debian 12 or newer.
set -euo pipefail
# Everything runs from main, so with "curl | bash" the whole script is read
# before any command could read the rest of stdin.
main() {
REPO="orhanbal/wecommander-releases"
TAG="sandbox-latest"
if [[ $EUID -ne 0 ]]; then echo "Run with sudo: curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash" >&2; exit 1; fi
[[ "$(uname -s)" == Linux ]] || { echo "This is for Linux. Windows: irm https://wecommander.app/install/sandbox.ps1 | iex   macOS: curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash" >&2; exit 1; }

ACTION=enable
case "${1:-}" in enable|disable|purge) ACTION="$1"; shift ;; esac

case "$(uname -m)" in
  x86_64|amd64) ARCH=x86_64 ;;
  aarch64|arm64) ARCH=aarch64 ;;
  *) echo "Unsupported processor $(uname -m); x86_64 and aarch64 are supported." >&2; exit 1 ;;
esac
ASSET="WECOMMANDER-Sandbox-linux-$ARCH.tar.gz"
command -v curl >/dev/null || { echo "curl is required." >&2; exit 1; }
command -v sha256sum >/dev/null || { echo "sha256sum is required." >&2; exit 1; }

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM
get() { curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location --max-time 300 "$1" -o "$2"; }
echo "Downloading the WECOMMANDER sandbox kit ($ARCH)..."
get "https://github.com/$REPO/releases/download/$TAG/$ASSET" "$tmp/$ASSET"
get "https://github.com/$REPO/releases/download/$TAG/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt"
expected="$(awk -v f="$ASSET" '$2==f || $2=="*"f {print $1}' "$tmp/SHA256SUMS.txt")"
actual="$(sha256sum "$tmp/$ASSET" | awk '{print $1}')"
if [[ -z "$expected" || "$expected" != "$actual" ]]; then
  echo "The sandbox kit does not match its published checksum; nothing was changed." >&2; exit 1
fi
mkdir "$tmp/kit"
tar -xzf "$tmp/$ASSET" -C "$tmp/kit" --no-same-owner
test -x "$tmp/kit/wecommander-sandboxd" && test -f "$tmp/kit/install-linux-sandbox.sh" || { echo "The sandbox kit is incomplete." >&2; exit 1; }

if [[ "$ACTION" == enable ]]; then
  bash "$tmp/kit/install-linux-sandbox.sh" enable "$tmp/kit/wecommander-sandboxd" --install-podman "$@"
else
  bash "$tmp/kit/install-linux-sandbox.sh" "$ACTION"
fi
}
main "$@" </dev/null
