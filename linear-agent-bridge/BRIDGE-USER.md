# Ubuntu Agent Bridge service identity (ABR-119)

The production `agent-bridge.service` runs the Node worker as the locked **agent-bridge** Unix identity (UID 975 on the current host). The short-lived root 1Password bootstrap resolver is separate: it must drop credentials and privileges **before** executing the worker. The unit uses `Type=notify` to register the non-root listener as systemd MainPID, with the worker `NoNewPrivs=1`. Agents cannot inherit the 1Password token or the readiness socket. Verify the worker identity through the listener PID and `/proc/PID/status`, not the root-owned systemd resolver supervisor.

## Canonical directories

- Immutable runtime: `/opt/services/agent-bridge`
- Durable job state: `/opt/state/services/agent-bridge/linear-agent-bridge`
- Nonsecret routing: `/opt/config/agent-bridge/runtime.env`
- Secret source: the 1Password `agent-bridge` Environment, resolved in memory
- Agent CLI/state isolation: domain agent homes under `/opt/state/agents` (ABR-121)

Do not write personal credentials into the Bridge runtime, transplant files from another account or copy old plaintext `.env` files into immutable code. The previous `bridge` user and `/home/bridge/agent-bridge` belong to the pre-ABR-119 deployment.

## Read-only verification

```sh
getent passwd agent-bridge
systemctl show agent-bridge.service -p ActiveState -p MainPID -p User -p ExecStart
curl --noproxy '*' -fsS http://127.0.0.1:8788/health
stat -c '%a %U:%G %n' /opt/state/services/agent-bridge
journalctl -u agent-bridge.service -n 40 --no-pager
```

Verified-memory authority remains independently SHA/PID-pinned and requires its own reviewed reactivation and canary acceptance after any Bridge deployment. An HTTP 200 on the Bridge does not imply memory-authority readiness.
