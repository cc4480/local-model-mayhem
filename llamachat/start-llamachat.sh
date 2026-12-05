#!/bin/bash
# One-click start for llamachat: the AlterEgo bridge (read-only unless ALTEREGO_DONTASK=1),
# then llama-server (which launches codemode), then Llama Chat in the browser.
# Anything already running is left alone, so clicking twice is harmless.
# LLAMACHAT_NO_BROWSER=1 skips opening the browser.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && . ./spark.env
PORT=${SPARK_PORT:-8080}
URL="http://127.0.0.1:$PORT"
BRIDGE="http://127.0.0.1:8767/health"

notify() {  # desktop notification + terminal line
  echo "llamachat: $1"
  if command -v notify-send >/dev/null; then notify-send -a llamachat -i internet-chat "llamachat" "$1"
  elif command -v kdialog >/dev/null; then kdialog --title llamachat --passivepopup "$1" 6; fi
}
bridge_up() { curl -s -m 2 "$BRIDGE" >/dev/null 2>&1; }
model_up() { curl -s -m 2 "$URL/health" 2>/dev/null | grep -q '"ok"'; }
pid_on_port() { ss -ltnp 2>/dev/null | grep "127.0.0.1:$1 " | grep -oE "pid=[0-9]+" | head -1 | cut -d= -f2; }

# 1. AlterEgo bridge
if ! bridge_up; then
  mkdir -p alterego-run-linux
  setsid nohup ./run-alterego-linux.sh >> alterego-run-linux/server.log 2>&1 < /dev/null &
  for _ in $(seq 1 30); do bridge_up && break; sleep 1; done
fi
bridge_up || { notify "The AlterEgo bridge did not start. See alterego-run-linux/server.log"; exit 1; }
[ -s alterego-run-linux/client_token ] || { notify "The bridge is not paired yet (README, setup step 3)"; exit 1; }

# 2. llama-server (+ codemode)
if ! model_up; then
  pid=$(pid_on_port "$PORT")
  if [ -n "$pid" ] && ! ps -o args= -p "$pid" | grep -q llama-server; then
    notify "Port $PORT is used by another program ($(ps -o comm= -p "$pid")). Set SPARK_PORT in spark.env"
    exit 1
  fi
  if [ -z "$pid" ]; then
    notify "Starting the model, this takes about 10-30 seconds"
    setsid nohup ./run-spark.sh >> server.log 2>&1 < /dev/null &
  fi
  for _ in $(seq 1 120); do model_up && break; sleep 2; done
fi
model_up || { notify "llama-server did not start. See server.log"; exit 1; }

notify "Ready: $URL"
[ "${LLAMACHAT_NO_BROWSER:-0}" = 1 ] || xdg-open "$URL" >/dev/null 2>&1 &
exit 0
