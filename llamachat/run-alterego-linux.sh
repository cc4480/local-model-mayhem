#!/bin/bash
# AlterEgo bridge (alterego-pc-agent, Linux provider) in DON'T-ASK mode on 127.0.0.1:8767.
# Every tool runs with NO approval, including shell, file writes/deletes, kill_process and
# power. Use it only on a dedicated test machine. Linux has no approval dialog, so without
# don't-ask mode every write tool is denied (fail closed) and only read tools work.
#
# AGENT_DIR: checkout of the private cc4480/alterego-pc-agent repo with a .venv (mcp>=2).
# State (pairing token, event log) goes to $STATE_DIR/pc-mcp-bridge.
AGENT_DIR=${AGENT_DIR:-$HOME/spark-test/alterego-pc-agent}
STATE_DIR=${STATE_DIR:-$(dirname "$(readlink -f "$0")")/alterego-run-linux}
cd "$AGENT_DIR" || exit 1
# Borrow the remote-desktop (xrdp/XFCE) session env so screen/window tools can see it.
pid=$(pgrep -u "$(id -u)" -x xfce4-session | head -1)
if [ -n "$pid" ]; then
  while IFS= read -r -d "" kv; do
    case "$kv" in DISPLAY=*|XAUTHORITY=*|DBUS_SESSION_BUS_ADDRESS=*|XDG_RUNTIME_DIR=*|XDG_CURRENT_DESKTOP=*|XDG_SESSION_TYPE=*) export "$kv";; esac
  done < /proc/$pid/environ
fi
: "${DISPLAY:=:10.0}"; export DISPLAY   # remote-desktop display if no XFCE session was found yet
[ -z "$XAUTHORITY" ] && [ -f "$HOME/.Xauthority" ] && export XAUTHORITY="$HOME/.Xauthority"
export PC_BRIDGE_PROVIDER=linux PC_BRIDGE_PORT=8767 PC_BRIDGE_HOST=127.0.0.1 \
       APPDATA="$STATE_DIR" PC_BRIDGE_HOT_RELOAD=0 \
       PC_BRIDGE_PERMISSION_MODE=dontask PC_BRIDGE_FULL_ACCESS_CONFIRM=0
exec .venv/bin/python -u server.py
