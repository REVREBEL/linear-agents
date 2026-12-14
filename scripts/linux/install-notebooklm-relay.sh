#!/usr/bin/env bash
set -euo pipefail

(( EUID == 0 )) || { echo "Run as root." >&2; exit 2; }
ROOT="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
SOURCE="$ROOT/bridge/server/mcp-relay"
SERVICE_TEMPLATE="$ROOT/scripts/linux/systemd/notebooklm-relay.service"
SERVICE_UNIT="/etc/systemd/system/notebooklm-relay.service"
DROPIN_DIR="/etc/systemd/system/agent-bridge.service.d"
DROPIN="$DROPIN_DIR/notebooklm-capability-store.conf"
STORE="/opt/state/notebooklm-capabilities"
RUNTIME="/opt/services/notebooklm-relay"

[[ -d "$SOURCE" && -f "$SERVICE_TEMPLATE" ]] || {
  echo "Run this installer from the ABR-132 repository." >&2
  exit 1
}
getent passwd agent-bridge >/dev/null || { echo "Missing agent-bridge service user." >&2; exit 1; }
[[ -x /opt/bin/node ]] || { echo "Missing /opt/bin/node." >&2; exit 1; }
[[ -f /opt/services/agent-bridge/agents/registry.json ]] || {
  echo "Missing deployed agent registry." >&2
  exit 1
}
systemctl is-active --quiet notebooklm-mcp.service || {
  echo "NotebookLM upstream service is not active." >&2
  exit 1
}
if ss -ltn | grep -qE '127\.0\.0\.1:9430[[:space:]]'; then
  echo "Port 9430 is already listening; refusing to replace an active relay." >&2
  exit 1
fi

getent group notebooklm-relay >/dev/null || groupadd --system notebooklm-relay
getent group notebooklm-capability >/dev/null || groupadd --system notebooklm-capability
if ! getent passwd notebooklm-relay >/dev/null; then
  useradd --system --no-create-home --home-dir /nonexistent \
    --shell /usr/sbin/nologin --gid notebooklm-relay \
    --groups notebooklm-capability notebooklm-relay
else
  usermod -aG notebooklm-capability notebooklm-relay
fi
usermod -aG notebooklm-capability agent-bridge

install -d -o agent-bridge -g notebooklm-capability -m 2750 "$STORE"
install -d -o root -g root -m 0755 "$RUNTIME"
for file in notebooklm-capability.mjs notebooklm-capability-store.mjs \
  notebooklm-proxy.mjs notebooklm-route.mjs notebooklm-relay-server.mjs \
  notebooklm-stdio-client.mjs; do
  [[ -f "$SOURCE/$file" ]] || { echo "Missing relay source: $file" >&2; exit 1; }
  install -o root -g root -m 0644 "$SOURCE/$file" "$RUNTIME/$file"
done

install -d -o root -g root -m 0755 "$DROPIN_DIR"
cat > "$DROPIN" <<'DROPIN_EOF'
[Service]
ReadWritePaths=
ReadWritePaths=/opt/state/services/agent-bridge /var/lib/agent-bridge/worktrees /opt/state/notebooklm-capabilities
DROPIN_EOF
chown root:root "$DROPIN"
chmod 0644 "$DROPIN"

install -o root -g root -m 0644 "$SERVICE_TEMPLATE" "$SERVICE_UNIT"
python3 "$ROOT/scripts/linux/configure-notebooklm-agent-mcp.py"
systemd-analyze verify "$SERVICE_UNIT"
systemctl daemon-reload
systemctl enable --now notebooklm-relay.service
for attempt in {1..20}; do
  if curl --fail --silent --show-error http://127.0.0.1:9430/health >/dev/null 2>&1; then
    break
  fi
  sleep 1
done
curl --fail --silent --show-error http://127.0.0.1:9430/health
systemctl is-active --quiet notebooklm-relay.service
LISTENER="$(ss -ltnH 'sport = :9430')"
grep -q '127\.0\.0\.1:9430' <<<"$LISTENER"
! grep -qE '0\.0\.0\.0:9430|\[::\]:9430' <<<"$LISTENER"

printf '\\nInstalled NotebookLM relay.\\n'
printf 'Service identity: '; id notebooklm-relay
printf 'Capability store: '; stat -c '%A %U:%G %n' "$STORE"
printf 'Listener: %s\\n' "$LISTENER"
printf 'agent-bridge must be restarted after the ABR-132 code is deployed so its new group membership and capability-store integration take effect.\\n'
