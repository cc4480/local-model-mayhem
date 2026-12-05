#!/bin/bash
# AlterEgo bridge (alterego-pc-agent, Linux provider) on 127.0.0.1:8767.
#
# Default: normal permission mode = READ-ONLY. Read tools run; every write tool needs an
# approval dialog, which Linux does not have, so writes are denied (fail closed).
# ALTEREGO_DONTASK=1: don't-ask mode. Every tool runs with NO approval, including shell,
# file writes/deletes, kill_process and power. Use it only on a dedicated test machine.
#
# SEARXNG_URL (e.g. http://127.0.0.1:8080): web_search uses that SearXNG instance.
# AGENT_DIR: checkout of the private cc4480/alterego-pc-agent repo with a .venv (mcp>=2).
# State (pairing token, event log) goes to $STATE_DIR/pc-mcp-bridge.
# Machine settings (ALTEREGO_DONTASK, SEARXNG_URL, ...) from spark.env next to this script.
SPARK_ENV="$(dirname "$(readlink -f "$0")")/spark.env"
[ -f "$SPARK_ENV" ] && { set -a; . "$SPARK_ENV"; set +a; }
AGENT_DIR=${AGENT_DIR:-$HOME/spark-test/alterego-pc-agent}
STATE_DIR=${STATE_DIR:-$(dirname "$(readlink -f "$0")")/alterego-run-linux}
cd "$AGENT_DIR" || exit 1
# Borrow the desktop session's env (XFCE over xrdp, or KDE Plasma) so window and screen
# tools can see it, also when started from systemd or SSH.
pid=
for proc in xfce4-session plasmashell kwin_wayland; do
  pid=$(pgrep -u "$(id -u)" -x "$proc" | head -1); [ -n "$pid" ] && break
done
if [ -n "$pid" ]; then
  while IFS= read -r -d "" kv; do
    case "$kv" in DISPLAY=*|WAYLAND_DISPLAY=*|XAUTHORITY=*|DBUS_SESSION_BUS_ADDRESS=*|XDG_RUNTIME_DIR=*|XDG_CURRENT_DESKTOP=*|XDG_SESSION_TYPE=*|YDOTOOL_SOCKET=*) export "$kv";; esac
  done < /proc/$pid/environ
fi
: "${DISPLAY:=${ALTEREGO_DISPLAY:-:0}}"; export DISPLAY   # xrdp sessions are usually :10.0
[ -z "$XAUTHORITY" ] && [ -f "$HOME/.Xauthority" ] && export XAUTHORITY="$HOME/.Xauthority"
export PC_BRIDGE_PROVIDER=linux PC_BRIDGE_PORT=8767 PC_BRIDGE_HOST=127.0.0.1 \
       APPDATA="$STATE_DIR" PC_BRIDGE_HOT_RELOAD=0
if [ "${ALTEREGO_DONTASK:-0}" = 1 ]; then
  export PC_BRIDGE_PERMISSION_MODE=dontask PC_BRIDGE_FULL_ACCESS_CONFIRM=0
fi
exec .venv/bin/python -u server.py
