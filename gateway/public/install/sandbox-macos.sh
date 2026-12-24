#!/bin/sh
# WECOMMANDER test environments (sandboxes) for macOS.
# Usage (in Terminal, as the Mac's owner; no sudo):
#   curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash
#   curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash -s -- --cpus 4 --memory 8 --disk 100
#   curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash -s -- disable   # stops the machine, keeps sandboxes
#   curl -fsSL https://wecommander.app/install/sandbox-macos.sh | bash -s -- purge     # deletes the machine and every sandbox
# Sandboxes run in a small Linux virtual machine (Lima on Apple's
# Virtualization framework, VM name wecommander-sandbox) with the same
# sandbox service as on Linux servers. No Mac folder is mounted in it and no
# port of it is forwarded to the Mac. Installs Lima with Homebrew when it is
# missing. The WECOMMANDER app's agent then reaches the service through
# `limactl shell` as the VM account wcagent; the agent never runs this script.
# Needs macOS 13 or newer (Apple Silicon recommended).
set -eu
# Everything runs from main, so with "curl | bash" the whole script is read
# before any command could read the rest of stdin.
main() {
REPO="orhanbal/wecommander-releases"
TAG="sandbox-latest"
VM="wecommander-sandbox"
CPUS=4
MEMORY=6
DISK=80
ACTION=enable
case "${1:-}" in enable|disable|purge) ACTION="$1"; shift ;; esac
while [ $# -gt 0 ]; do
  case "$1" in
    --cpus) CPUS="${2:?}"; shift 2 ;;
    --memory) MEMORY="${2:?}"; shift 2 ;;
    --disk) DISK="${2:?}"; shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
case "$CPUS$MEMORY$DISK" in *[!0-9]*) echo "--cpus, --memory (GiB) and --disk (GiB) take whole numbers." >&2; exit 2 ;; esac

[ "$(uname -s)" = Darwin ] || { echo "This is for macOS. Linux: curl -fsSL https://wecommander.app/install/sandbox.sh | sudo bash" >&2; exit 1; }
[ "$(id -u)" -ne 0 ] || { echo "Run this as yourself, not with sudo." >&2; exit 1; }
major="$(sw_vers -productVersion | cut -d. -f1)"
[ "$major" -ge 13 ] || { echo "Sandboxes need macOS 13 (Ventura) or newer." >&2; exit 1; }

find_limactl() {
  for p in /opt/homebrew/bin/limactl /usr/local/bin/limactl; do [ -x "$p" ] && { echo "$p"; return; }; done
  command -v limactl 2>/dev/null || true
}
LIMACTL="$(find_limactl)"
# Read by the agent: sandboxes are off while it exists (see sandbox_ops.rs).
MARKER="$HOME/Library/Application Support/WECOMMANDER/sandbox-disabled"

if [ "$ACTION" != enable ]; then
  if [ -z "$LIMACTL" ] || ! "$LIMACTL" list --quiet 2>/dev/null | grep -qx "$VM"; then
    echo "Sandboxes are not set up on this Mac."; exit 0
  fi
  "$LIMACTL" stop "$VM" >/dev/null 2>&1 || true
  if [ "$ACTION" = purge ]; then
    "$LIMACTL" delete --force "$VM"
    rm -f "$MARKER"
    echo "Sandboxes removed: the $VM machine and every sandbox in it are gone."
  else
    mkdir -p "$(dirname "$MARKER")" && touch "$MARKER"
    echo "Sandboxes turned off: the machine is stopped and kept with its sandboxes; run this again without 'disable' to turn them back on, or with 'purge' to remove them."
  fi
  exit 0
fi

if [ -z "$LIMACTL" ]; then
  BREW=""
  for p in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$p" ] && BREW="$p" && break; done
  if [ -z "$BREW" ]; then
    echo "Lima is needed and is installed with Homebrew, which is not on this Mac." >&2
    echo "Install Homebrew from https://brew.sh, then run this command again." >&2
    exit 1
  fi
  echo "Installing Lima with Homebrew..."
  "$BREW" install lima
  LIMACTL="$(find_limactl)"
  [ -n "$LIMACTL" ] || { echo "Lima did not install." >&2; exit 1; }
fi

case "$(uname -m)" in arm64) ARCH=aarch64 ;; x86_64) ARCH=x86_64 ;; *) echo "Unsupported Mac processor." >&2; exit 1 ;; esac
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT INT TERM

if ! "$LIMACTL" list --quiet 2>/dev/null | grep -qx "$VM"; then
  cat >"$tmp/$VM.yaml" <<YAML
# WECOMMANDER sandboxes: a Linux VM for rootless Podman. Nothing of the Mac
# is mounted and no guest port is forwarded.
vmType: vz
images:
- location: "https://cloud-images.ubuntu.com/releases/24.04/release/ubuntu-24.04-server-cloudimg-arm64.img"
  arch: "aarch64"
- location: "https://cloud-images.ubuntu.com/releases/24.04/release/ubuntu-24.04-server-cloudimg-amd64.img"
  arch: "x86_64"
cpus: $CPUS
memory: "${MEMORY}GiB"
disk: "${DISK}GiB"
mounts: []
containerd:
  system: false
  user: false
portForwards:
- guestIPMustBeZero: false
  guestPortRange: [1, 65535]
  ignore: true
YAML
  echo "Creating the sandbox machine ($CPUS CPU, ${MEMORY} GB memory, up to ${DISK} GB disk)..."
  "$LIMACTL" create --tty=false --name "$VM" "$tmp/$VM.yaml"
fi
echo "Starting the sandbox machine (the first start downloads Ubuntu and takes a few minutes)..."
"$LIMACTL" start --tty=false "$VM"

ASSET="WECOMMANDER-Sandbox-linux-$ARCH.tar.gz"
get() { curl --proto '=https' --tlsv1.2 --fail --silent --show-error --location --max-time 300 "$1" -o "$2"; }
echo "Downloading the WECOMMANDER sandbox kit ($ARCH)..."
get "https://github.com/$REPO/releases/download/$TAG/$ASSET" "$tmp/$ASSET"
get "https://github.com/$REPO/releases/download/$TAG/SHA256SUMS.txt" "$tmp/SHA256SUMS.txt"
expected="$(awk -v f="$ASSET" '$2==f || $2=="*"f {print $1}' "$tmp/SHA256SUMS.txt")"
actual="$(shasum -a 256 "$tmp/$ASSET" | awk '{print $1}')"
if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
  echo "The sandbox kit does not match its published checksum; nothing was installed." >&2; exit 1
fi
"$LIMACTL" copy "$tmp/$ASSET" "$VM:/tmp/wecommander-sandbox-kit.tar.gz"
echo "Setting up the sandbox service in the machine..."
"$LIMACTL" shell --workdir / "$VM" sudo bash -c '
set -euo pipefail
kit=$(mktemp -d)
tar -xzf /tmp/wecommander-sandbox-kit.tar.gz -C "$kit" --no-same-owner
rm -f /tmp/wecommander-sandbox-kit.tar.gz
id wcagent >/dev/null 2>&1 || useradd --create-home --shell /usr/sbin/nologin --comment "WECOMMANDER agent (from the Mac)" wcagent
bash "$kit/install-linux-sandbox.sh" enable "$kit/wecommander-sandboxd" --agent-user wcagent --storage /srv --install-podman
rm -rf "$kit"
'
rm -f "$MARKER"
echo
echo "WECOMMANDER sandboxes are on for this Mac. The WECOMMANDER app notices within two minutes."
}
main "$@" </dev/null
