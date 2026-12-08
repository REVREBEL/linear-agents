#!/usr/bin/env bash
# Install only the reviewed hardened unit. Never replace a live unit silently.
set -euo pipefail
[[ "$(uname -s)" == Linux ]] || { echo "Linux required" >&2; exit 2; }
ACTION="${1:---print}"
HERE="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$HERE/systemd/agent-bridge.service"
UNIT=/etc/systemd/system/agent-bridge.service
[[ -f "$TEMPLATE" && ! -L "$TEMPLATE" ]] || { echo "Missing reviewed unit template" >&2; exit 1; }
source "$HERE/shared-volta-preflight.sh"
case "$ACTION" in
  --print) cat "$TEMPLATE";;
  --install|--replace)
    (( EUID == 0 )) || { echo "Root operator required" >&2; exit 1; }
    verify_shared_volta_runtime /opt/tools/volta agent-bridge
    [[ -x /opt/bin/node ]] || { echo "Missing shared Node" >&2; exit 1; }
    [[ -f /opt/services/agent-bridge/scripts/linux/launch-sealed-bridge.sh ]] ||
      { echo "Missing immutable release launcher" >&2; exit 1; }
    [[ -d /opt/services/agent-bridge ]] ||
      { echo "Missing /opt/services/agent-bridge" >&2; exit 1; }
    [[ -f /opt/secrets/agent-bridge.env ]] ||
      { echo "Missing protected agent-bridge environment" >&2; exit 1; }
    if [[ -e "$UNIT" ]]; then
      [[ "$ACTION" == --replace ]] || { echo "Unit already exists" >&2; exit 1; }
      cp -p "$UNIT" "$UNIT.backup.$(date +%Y%m%d-%H%M%S)"
    fi
    install -m 0644 -o root -g root "$TEMPLATE" "$UNIT"
    systemd-analyze verify "$UNIT"
    systemctl daemon-reload
    echo "Installed hardened unit (not restarted or enabled).";;
  *) echo "Usage: $0 {--print|--install|--replace}" >&2; exit 2;;
esac
