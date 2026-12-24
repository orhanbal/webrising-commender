#!/usr/bin/env bash
# Turns WECOMMANDER test environments (sandboxes) on or off on a Linux machine.
# Nothing here runs unless the machine owner runs it; the agent never installs
# this by itself. Design: docs/WECOMMANDER_SANDBOX_P0.md.
#
#   sudo bash install-linux-sandbox.sh enable /path/to/wecommander-sandboxd [--storage DIR] [--agent-user NAME] [--install-podman]
#   sudo bash install-linux-sandbox.sh disable   # stops the service, keeps sandboxes on disk
#   sudo bash install-linux-sandbox.sh purge     # also removes every sandbox and the wcsandbox account
#
# enable:
#   - needs rootless Podman 4.4 or later (--install-podman installs podman,
#     uidmap and passt with apt when they are missing);
#   - creates the system account wcsandbox with its own subordinate id range
#     and lets its user services run without a login (linger);
#   - delegates the cpu, io, memory and pids cgroup controllers to user
#     services, so sandbox limits hold;
#   - runs wecommander-sandboxd as a user service of wcsandbox, listening on
#     /run/wecommander-sandbox/sandboxd.sock; only the agent's account may
#     use it (checked by the service with SO_PEERCRED);
#   - prepares DIR/WECOMMANDER-Sandboxes (default DIR: /srv) for sandboxes.
set -euo pipefail
if [[ $EUID -ne 0 ]]; then echo "Run as root." >&2; exit 1; fi

ACCOUNT=wcsandbox
HOME_DIR=/var/lib/wecommander-sandbox
BIN=/usr/local/bin/wecommander-sandboxd
RUN_DIR=/run/wecommander-sandbox
TMPFILES=/etc/tmpfiles.d/wecommander-sandbox.conf
DELEGATE=/etc/systemd/system/user@.service.d/wecommander-sandbox-delegate.conf
AGENT_UNIT=/etc/systemd/system/webrising-commender.service
USER_UNIT_NAME=wecommander-sandboxd.service

ACTION="${1:-}"
shift || true
BINARY=""
STORAGE=/srv
AGENT_USER=""
INSTALL_PODMAN=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --storage) STORAGE="${2:?--storage needs a folder}"; shift 2 ;;
    --agent-user) AGENT_USER="${2:?--agent-user needs a name}"; shift 2 ;;
    --install-podman) INSTALL_PODMAN=1; shift ;;
    --*) echo "Unknown option: $1" >&2; exit 2 ;;
    *) BINARY="$1"; shift ;;
  esac
done

user_systemctl() {
  systemctl --user -M "$ACCOUNT@" "$@"
}

stop_service() {
  if id "$ACCOUNT" >/dev/null 2>&1 && loginctl show-user "$ACCOUNT" >/dev/null 2>&1; then
    user_systemctl disable --now "$USER_UNIT_NAME" >/dev/null 2>&1 || true
  fi
}

case "$ACTION" in
  enable) ;;
  disable|purge)
    stop_service
    if id "$ACCOUNT" >/dev/null 2>&1; then
      if [[ "$ACTION" == purge ]]; then
        # Containers and images belong to wcsandbox; remove them as wcsandbox.
        runuser -u "$ACCOUNT" -- env XDG_RUNTIME_DIR="/run/user/$(id -u "$ACCOUNT")" podman system reset --force >/dev/null 2>&1 || true
      fi
      loginctl disable-linger "$ACCOUNT" || true
    fi
    rm -f "$TMPFILES" "$DELEGATE"
    rm -rf "$RUN_DIR"
    systemctl daemon-reload
    if [[ "$ACTION" == purge ]]; then
      if id "$ACCOUNT" >/dev/null 2>&1; then
        # Every prepared storage folder was recorded at enable time.
        if [[ -f "$HOME_DIR/storage-roots" ]]; then
          while IFS= read -r base; do
            [[ "$base" == /*/WECOMMANDER-Sandboxes && -d "$base" && ! -L "$base" ]] && rm -rf --one-file-system -- "$base"
          done <"$HOME_DIR/storage-roots"
        fi
        pkill -u "$ACCOUNT" || true
        sleep 1
        userdel -r "$ACCOUNT" 2>/dev/null || userdel "$ACCOUNT"
        rm -rf --one-file-system -- "$HOME_DIR"
        sed -i "/^$ACCOUNT:/d" /etc/subuid /etc/subgid
      fi
      rm -f "$BIN"
      echo "Sandboxes removed: the service, every sandbox and the $ACCOUNT account are gone."
    else
      echo "Sandboxes turned off. Sandboxes stay on disk; 'purge' removes them."
    fi
    exit 0
    ;;
  *)
    echo "Usage: sudo bash install-linux-sandbox.sh enable /path/to/wecommander-sandboxd [--storage DIR] [--agent-user NAME] [--install-podman]" >&2
    echo "   or: sudo bash install-linux-sandbox.sh disable | purge" >&2
    exit 2
    ;;
esac

# --- enable ---------------------------------------------------------------
if [[ -z "$BINARY" ]]; then echo "Give the path to wecommander-sandboxd." >&2; exit 2; fi
BINARY="$(readlink -f -- "$BINARY")"
test -x "$BINARY" || { echo "$BINARY is not executable." >&2; exit 1; }

if [[ -z "$AGENT_USER" ]]; then
  [[ -f "$AGENT_UNIT" ]] || { echo "No WECOMMANDER agent service found; install the agent first or pass --agent-user." >&2; exit 1; }
  AGENT_USER="$(sed -n 's/^User=//p' "$AGENT_UNIT" | head -n1)"
fi
if [[ ! "$AGENT_USER" =~ ^[a-z_][a-z0-9_-]*$ ]] || [[ "$AGENT_USER" == root ]]; then
  echo "The agent account must be a normal account, not '$AGENT_USER'." >&2; exit 1
fi
AGENT_UID="$(id -u "$AGENT_USER")"

if ! command -v podman >/dev/null || ! command -v newuidmap >/dev/null || ! command -v pasta >/dev/null; then
  if [[ "$INSTALL_PODMAN" == 1 ]] && command -v apt-get >/dev/null; then
    echo "Installing podman, uidmap and passt..."
    DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y podman uidmap passt >/dev/null
  else
    echo "Rootless Podman is needed: podman, uidmap (newuidmap) and passt (pasta)." >&2
    echo "Install them, or run again with --install-podman (apt)." >&2
    exit 1
  fi
fi
PODMAN_VERSION="$(podman --version | awk '{print $3}')"
if ! printf '%s\n%s\n' 4.4.0 "$PODMAN_VERSION" | sort -V -C; then
  echo "Podman $PODMAN_VERSION is too old; sandboxes need 4.4 or later (Ubuntu 24.04, Debian 12 or newer)." >&2
  exit 1
fi
if [[ "$(stat -fc %T /sys/fs/cgroup)" != cgroup2fs ]]; then
  echo "Sandboxes need cgroup v2 (the unified hierarchy)." >&2; exit 1
fi

STORAGE="$(readlink -f -- "$STORAGE")"
[[ -d "$STORAGE" ]] || { echo "Storage folder $STORAGE does not exist." >&2; exit 1; }
case "$STORAGE" in
  /|/bin*|/boot*|/dev*|/etc*|/lib*|/proc*|/root*|/run*|/sbin*|/sys*|/usr*|/var/lib/docker*|/var/lib/containers*|/var/log*)
    echo "$STORAGE is a system folder; choose a data folder or disk." >&2; exit 1 ;;
esac

# The account: no password, no login shell, its own home and id range.
if ! id "$ACCOUNT" >/dev/null 2>&1; then
  useradd --system --create-home --home-dir "$HOME_DIR" --shell /usr/sbin/nologin \
    --comment "WECOMMANDER sandboxes" "$ACCOUNT"
fi
chmod 0750 "$HOME_DIR"
next_range() {
  awk -F: 'BEGIN{m=100000} {e=$2+$3; if (e>m) m=e} END{print m}' "$1" 2>/dev/null || echo 100000
}
if ! grep -q "^$ACCOUNT:" /etc/subuid 2>/dev/null; then
  S="$(next_range /etc/subuid)"; usermod --add-subuids "$S-$((S + 65535))" "$ACCOUNT"
fi
if ! grep -q "^$ACCOUNT:" /etc/subgid 2>/dev/null; then
  S="$(next_range /etc/subgid)"; usermod --add-subgids "$S-$((S + 65535))" "$ACCOUNT"
fi
# The agent reaches the socket through the account's group.
usermod -aG "$ACCOUNT" "$AGENT_USER"

# Limits for user services (cpu is not delegated by default on older systemd).
mkdir -p "$(dirname "$DELEGATE")"
cat >"$DELEGATE" <<EOF
# WECOMMANDER sandboxes: let rootless Podman apply CPU, IO, memory and process limits.
[Service]
Delegate=cpu cpuset io memory pids
EOF
cat >"$TMPFILES" <<EOF
d $RUN_DIR 0750 $ACCOUNT $ACCOUNT -
EOF
systemd-tmpfiles --create "$TMPFILES"
systemctl daemon-reload

install -m 0755 "$BINARY" "$BIN.new"
mv -f "$BIN.new" "$BIN"

BASE="$STORAGE/WECOMMANDER-Sandboxes"
if [[ -L "$BASE" ]]; then echo "$BASE must not be a symbolic link." >&2; exit 1; fi
install -d -o "$ACCOUNT" -g "$ACCOUNT" -m 0700 "$BASE"
touch "$HOME_DIR/storage-roots"
grep -qxF "$BASE" "$HOME_DIR/storage-roots" || echo "$BASE" >>"$HOME_DIR/storage-roots"

loginctl enable-linger "$ACCOUNT"
for _ in $(seq 1 30); do
  user_systemctl is-system-running >/dev/null 2>&1 && break
  user_systemctl show-environment >/dev/null 2>&1 && break
  sleep 1
done

SANDBOX_UID="$(id -u "$ACCOUNT")"
UNIT_DIR="$HOME_DIR/.config/systemd/user"
install -d -o "$ACCOUNT" -g "$ACCOUNT" -m 0700 "$HOME_DIR/.config" "$HOME_DIR/.config/systemd" "$UNIT_DIR"
cat >"$UNIT_DIR/$USER_UNIT_NAME" <<EOF
[Unit]
Description=WECOMMANDER sandboxes (rootless Podman)

[Service]
Type=simple
# Podman finds its runtime and storage through these; set them so nothing
# inherited from whoever ran systemctl can point it elsewhere.
Environment=XDG_RUNTIME_DIR=/run/user/$SANDBOX_UID
Environment=HOME=$HOME_DIR
ExecStart=$BIN --socket $RUN_DIR/sandboxd.sock --state-dir $HOME_DIR/state --allow-uid $AGENT_UID
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=default.target
EOF
chown "$ACCOUNT:$ACCOUNT" "$UNIT_DIR/$USER_UNIT_NAME"
user_systemctl daemon-reload
user_systemctl enable "$USER_UNIT_NAME" >/dev/null
user_systemctl restart "$USER_UNIT_NAME"
for _ in $(seq 1 20); do [[ -S "$RUN_DIR/sandboxd.sock" ]] && break; sleep 0.5; done
if [[ ! -S "$RUN_DIR/sandboxd.sock" ]]; then
  echo "The sandbox service did not start. Inspect: sudo journalctl _UID=$(id -u "$ACCOUNT") -n 30 --no-pager" >&2
  exit 1
fi
# The agent picks up its new group on restart.
if systemctl is-active --quiet webrising-commender.service; then
  systemctl restart webrising-commender.service
fi
echo "WECOMMANDER sandboxes: on (account=$ACCOUNT, agent=$AGENT_USER, storage=$BASE, podman=$PODMAN_VERSION)"
