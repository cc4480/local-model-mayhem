#!/bin/bash
# Stop llamachat: llama-server (and the codemode gateway it launched) and the AlterEgo bridge.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && . ./spark.env
PORT=${SPARK_PORT:-8080}

notify() {
  echo "llamachat: $1"
  if command -v notify-send >/dev/null; then notify-send -a llamachat -i internet-chat "llamachat" "$1"
  elif command -v kdialog >/dev/null; then kdialog --title llamachat --passivepopup "$1" 6; fi
}
stop_port() {  # stop the process listening on 127.0.0.1:$1 if its command line matches $2
  local pid
  pid=$(ss -ltnp 2>/dev/null | grep "127.0.0.1:$1 " | grep -oE "pid=[0-9]+" | head -1 | cut -d= -f2)
  [ -n "$pid" ] || return 0
  ps -o args= -p "$pid" | grep -q "$2" || { echo "port $1 belongs to another program; left alone"; return 0; }
  kill "$pid"
  for _ in $(seq 1 15); do kill -0 "$pid" 2>/dev/null || return 0; sleep 1; done
  kill -9 "$pid" 2>/dev/null
}

stop_port "$PORT" llama-server
# llama-server's codemode gateway does not always exit with it; stop this install's copies.
# Match the marker run-spark.sh exports, not the command line: a benchmark server started from
# this folder runs the same codemode-expose.mjs, and killing that one would be a surprise.
for env in /proc/[0-9]*/environ; do
  pid=${env#/proc/}; pid=${pid%/environ}
  grep -qz "^LLAMACHAT_GATEWAY=$PWD$" "$env" 2>/dev/null || continue
  ps -o args= -p "$pid" 2>/dev/null | grep -qE 'codemode-expose\.mjs|codemode/server\.js' && kill "$pid" 2>/dev/null
done
stop_port 8767 "server.py"
notify "Stopped"
