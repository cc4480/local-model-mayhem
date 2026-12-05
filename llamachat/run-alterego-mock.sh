#!/bin/bash
# AlterEgo bridge with the MOCK provider (in-memory, touches nothing real) on 127.0.0.1:8766.
# The mock filesystem lives under /mockhome and starts empty; seed it with write_file.
HERE=$(dirname "$(readlink -f "$0")")
AGENT_DIR=${AGENT_DIR:-$HERE/alterego-pc-agent}
STATE_DIR=${STATE_DIR:-$HERE/alterego-run}
[ -x "$AGENT_DIR/.venv/bin/python" ] || {
  echo "run-alterego-mock.sh: no AlterEgo checkout with a .venv at $AGENT_DIR (set AGENT_DIR)" >&2; exit 1; }
cd "$AGENT_DIR" || { echo "run-alterego-mock.sh: cannot enter $AGENT_DIR" >&2; exit 1; }
export PC_BRIDGE_PROVIDER=mock PC_BRIDGE_PORT=8766 PC_BRIDGE_HOST=127.0.0.1 \
       APPDATA="$STATE_DIR" PC_BRIDGE_HOT_RELOAD=0
exec .venv/bin/python -u server.py
