#!/usr/bin/env bash
set -euo pipefail

(( EUID == 0 )) || { echo "Run as root." >&2; exit 2; }
ROOT="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
SOURCE="$ROOT/bridge/server/mcp-relay"
SERVICE_TEMPLATE="$ROOT/scripts/linux/systemd/notebooklm-relay.service"
SERVICE_UNIT="/etc/systemd/system/notebooklm-relay.service"
AUTHORITY_TEMPLATE="$ROOT/scripts/linux/systemd/notebooklm-authority.service"
AUTHORITY_UNIT="/etc/systemd/system/notebooklm-authority.service"
DROPIN_DIR="/etc/systemd/system/agent-bridge.service.d"
DROPIN="$DROPIN_DIR/notebooklm-capability-store.conf"
STORE="/opt/state/notebooklm-capabilities"
RUNTIME="/opt/services/notebooklm-relay"
AUTHORITY_RUNTIME="/opt/services/notebooklm-authority"

[[ -d "$SOURCE" && -f "$SERVICE_TEMPLATE" && -f "$AUTHORITY_TEMPLATE" ]] || {
  echo "Run this installer from the ABR-132 repository." >&2
  exit 1
}
getent passwd agent-bridge >/dev/null || { echo "Missing agent-bridge service user." >&2; exit 1; }
[[ -x /opt/bin/node && -x /usr/bin/node && ! -L /usr/bin/node && "$(stat -c %u /usr/bin/node)" == 0 ]] || { echo "Missing trusted direct Node runtime or CLI shim." >&2; exit 1; }
[[ -f /opt/services/agent-bridge/agents/registry.json ]] || {
  echo "Missing deployed agent registry." >&2
  exit 1
}
systemctl is-active --quiet notebooklm-mcp.service || {
  echo "NotebookLM upstream service is not active." >&2
  exit 1
}
command -v nft >/dev/null || { echo "nftables is required for NotebookLM upstream isolation." >&2; exit 1; }
command -v setfacl >/dev/null || {
  echo "setfacl is required to clear stale capability-store ACLs." >&2
  exit 1
}
# Stop only the NotebookLM services before checking the port. If another
# process owns 9430, the Bridge remains available and installation aborts.
for unit in notebooklm-relay.socket notebooklm-authority.service notebooklm-relay.service; do
  if systemctl cat "$unit" >/dev/null 2>&1; then
    systemctl stop "$unit"
  fi
done
if [[ -n "$(ss -H -ltn 'sport = :9430')" ]]; then
  echo "Port 9430 is already listening; refusing to replace an active relay." >&2
  exit 1
fi
# The Bridge and its agent children must release the old capability-store
# directory before its ownership and supplementary-group boundary is changed.
if systemctl cat agent-bridge.service >/dev/null 2>&1; then
  systemctl stop agent-bridge.service
fi

getent group notebooklm-relay >/dev/null || groupadd --system notebooklm-relay
getent group notebooklm-capability >/dev/null || groupadd --system notebooklm-capability
getent group notebooklm-authority >/dev/null || groupadd --system notebooklm-authority
if ! getent passwd notebooklm-relay >/dev/null; then
  useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --gid notebooklm-relay \
    --groups notebooklm-capability notebooklm-relay
else
  usermod -g notebooklm-relay -aG notebooklm-capability -s /usr/sbin/nologin notebooklm-relay
fi
if ! getent passwd notebooklm-authority >/dev/null; then
  useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --gid notebooklm-authority \
    --groups agent-bridge,notebooklm-capability notebooklm-authority
else
  usermod -g notebooklm-authority -aG agent-bridge,notebooklm-capability \
    -s /usr/sbin/nologin notebooklm-authority
fi
gpasswd -M notebooklm-authority,notebooklm-relay notebooklm-capability

# Permit only the trusted relay and root operator to reach the ABR-131
# upstream. Use a dedicated nftables table, never flush shared host rules.
relay_uid="$(id -u notebooklm-relay)"
install -d -o root -g root -m 0755 /etc/agent-bridge
guard_rules="$(mktemp /etc/agent-bridge/.notebooklm-guard.XXXXXX)"
trap 'rm -f -- "$guard_rules"' EXIT
cat > "$guard_rules" <<GUARD_EOF
destroy table inet notebooklm_upstream_guard
table inet notebooklm_upstream_guard {
  chain output {
    type filter hook output priority filter; policy accept;
    ip daddr 127.0.0.1 tcp dport 9420 meta skuid != { 0, $relay_uid } reject with tcp reset
  }
}
GUARD_EOF
nft --check --file "$guard_rules"
install -o root -g root -m 0600 "$guard_rules" /etc/agent-bridge/notebooklm-upstream-guard.nft
install -o root -g root -m 0644 "$ROOT/scripts/linux/systemd/notebooklm-upstream-guard.service" /etc/systemd/system/notebooklm-upstream-guard.service
install -d -o root -g root -m 0755 /etc/systemd/system/notebooklm-mcp.service.d
cat > /etc/systemd/system/notebooklm-mcp.service.d/upstream-guard.conf <<'GUARD_UNIT'
[Unit]
Requires=notebooklm-upstream-guard.service
After=notebooklm-upstream-guard.service
GUARD_UNIT
chown root:root /etc/systemd/system/notebooklm-mcp.service.d/upstream-guard.conf
chmod 0644 /etc/systemd/system/notebooklm-mcp.service.d/upstream-guard.conf
systemctl daemon-reload
systemctl enable notebooklm-upstream-guard.service
systemctl restart notebooklm-upstream-guard.service
nft list table inet notebooklm_upstream_guard >/dev/null

for directory in "$STORE" "$RUNTIME" "$AUTHORITY_RUNTIME"; do
  [[ ! -L "$directory" ]] || { echo "Refusing symlinked runtime directory: $directory" >&2; exit 1; }
done
if [[ -d "$STORE" ]]; then
  # Lock every directory before inspecting or changing records. The Bridge,
  # authority and relay were stopped above, so no old agent can race this pass.
  find -P "$STORE" -type d -exec chown root:root {} +
  find -P "$STORE" -type d -exec chmod 0700 {} +
  find -P "$STORE" -type l -delete
  SPECIAL_RECORD="$(find -P "$STORE" ! -type d ! -type f -print -quit)"
  if [[ -n "$SPECIAL_RECORD" ]]; then
    echo "Refusing non-regular capability-store entry: $SPECIAL_RECORD" >&2
    exit 1
  fi
  HARDLINKED_RECORD="$(find -P "$STORE" -type f -links +1 -print -quit)"
  if [[ -n "$HARDLINKED_RECORD" ]]; then
    echo "Refusing capability-store hard link; review before changing ownership: $HARDLINKED_RECORD" >&2
    exit 1
  fi
  find -P "$STORE" -type d -exec chown notebooklm-authority:notebooklm-capability {} +
  find -P "$STORE" -type d -exec chmod 2750 {} +
  find -P "$STORE" -type f -exec chown notebooklm-authority:notebooklm-capability {} +
  find -P "$STORE" -type f -exec chmod 0640 {} +
else
  install -d -o notebooklm-authority -g notebooklm-capability -m 2750 "$STORE"
fi
find -P "$STORE" -exec setfacl -b {} +
find -P "$STORE" -type d -exec setfacl -k {} +
install -d -o root -g root -m 0755 "$RUNTIME" "$AUTHORITY_RUNTIME"
for file in notebooklm-capability.mjs notebooklm-capability-store.mjs \
  notebooklm-proxy.mjs notebooklm-route.mjs notebooklm-relay-server.mjs \
  notebooklm-stdio-client.mjs notebooklm-scope.mjs notebooklm-live-admission.mjs; do
  [[ -f "$SOURCE/$file" ]] || { echo "Missing relay source: $file" >&2; exit 1; }
  install -o root -g root -m 0644 "$SOURCE/$file" "$RUNTIME/$file"
done
for file in notebooklm-capability-authority-http.mjs \
  notebooklm-capability-authority-server.mjs notebooklm-capability-store.mjs; do
  [[ -f "$SOURCE/$file" ]] || { echo "Missing authority source: $file" >&2; exit 1; }
  install -o root -g root -m 0644 "$SOURCE/$file" "$AUTHORITY_RUNTIME/$file"
done
# Keep the host executable link pointing to its canonical tool directory.
install -d -o root -g root -m 0755 /opt/tools/scripts
install -o root -g root -m 0755 "$ROOT/scripts/linux/op-service-exec.py" /opt/tools/scripts/op-service-exec
ln -sfn /opt/tools/scripts/op-service-exec /opt/bin/op-service-exec
install -o root -g root -m 0644 "$ROOT/scripts/linux/systemd/notebooklm-bridge.tmpfiles.conf" /etc/tmpfiles.d/notebooklm-bridge.conf
systemd-tmpfiles --create /etc/tmpfiles.d/notebooklm-bridge.conf

install -d -o root -g root -m 0755 "$DROPIN_DIR"
cat > "$DROPIN" <<'DROPIN_EOF'
[Unit]
Wants=notebooklm-authority.service
After=notebooklm-authority.service

[Service]
ReadWritePaths=
ReadWritePaths=/opt/state/services/agent-bridge /var/lib/agent-bridge/worktrees /run/notebooklm-live-admission
DROPIN_EOF
chown root:root "$DROPIN"
chmod 0644 "$DROPIN"

install -o root -g root -m 0644 "$SERVICE_TEMPLATE" "$SERVICE_UNIT"
install -o root -g root -m 0644 "$ROOT/scripts/linux/systemd/notebooklm-relay.socket" /etc/systemd/system/notebooklm-relay.socket
install -o root -g root -m 0644 "$AUTHORITY_TEMPLATE" "$AUTHORITY_UNIT"
python3 "$ROOT/scripts/linux/configure-notebooklm-agent-mcp.py"
systemd-analyze verify "$SERVICE_UNIT" "$AUTHORITY_UNIT"
POLICY=/opt/config/agent-bridge/notebooklm-scope.json
if [[ ! -e "$POLICY" && ! -L "$POLICY" ]]; then
  (umask 022; set -o noclobber; printf '%s\n' '{"version":1,"tenants":{}}' > "$POLICY")
fi
[[ -f "$POLICY" && ! -L "$POLICY" && "$(stat -c '%u:%a' "$POLICY")" == 0:644 ]]
systemctl daemon-reload
systemctl disable notebooklm-authority.service >/dev/null 2>&1 || true
systemctl disable notebooklm-relay.service >/dev/null 2>&1 || true
systemctl enable --now notebooklm-relay.socket
for attempt in {1..20}; do
  if curl --unix-socket /run/notebooklm-relay/mcp.sock --fail --silent --show-error http://localhost/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl --unix-socket /run/notebooklm-relay/mcp.sock --fail --silent --show-error http://localhost/health
systemctl is-active --quiet notebooklm-relay.service
LISTENER="$(stat -c '%F %U:%G %a %n' /run/notebooklm-relay/mcp.sock)"
[[ "$(stat -c '%U:%a' /run/notebooklm-relay)" == root:755 ]]
[[ "$(stat -c '%U:%G:%a' /run/notebooklm-relay/mcp.sock)" == notebooklm-relay:agent-bridge:660 ]]
printf '\\nInstalled NotebookLM relay and capability authority.\\n'
printf 'Relay identity: '; id notebooklm-relay
printf 'Authority identity: '; id notebooklm-authority
printf 'Capability store: '; stat -c '%A %U:%G %n' "$STORE"
printf 'Authority service: disabled pending secret configuration\n'
printf 'Listener: %s\\n' "$LISTENER"
printf 'Add NOTEBOOKLM_AUTHORITY_SECRET (at least 32 bytes) to the canonical 1Password Environment, then run: systemctl enable --now notebooklm-authority.service\\n'
printf 'agent-bridge remains stopped until the authority service is active; then run: systemctl start agent-bridge.service\\n'
