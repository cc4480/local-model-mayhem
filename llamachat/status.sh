#!/bin/bash
# status.sh - one screen about this install: what is up, what it costs, what is cached.
#
#   ./status.sh          for humans
#   ./status.sh --json   one JSON object, for a monitor or a dashboard
#
# Exit code is the verdict: 0 up and healthy, 1 down, 2 up but degraded (no primer cache,
# no tool gateway). A cron job or systemd timer can run it and only look at $?.
set -u
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && . ./spark.env
PORT=${SPARK_PORT:-8080}
URL="http://127.0.0.1:$PORT"
BRIDGE=http://127.0.0.1:8767
JSON=0; [ "${1:-}" = "--json" ] && JSON=1

pid_port() { ss -ltnp 2>/dev/null | grep "127.0.0.1:$1 " | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2; }
rss_mb() { [ -n "${1:-}" ] && awk '/VmRSS/{printf "%d", $2/1024}' "/proc/$1/status" 2>/dev/null; }
cpu_pct() { [ -n "${1:-}" ] && ps -o %cpu= -p "$1" 2>/dev/null | tr -d ' '; }
human() { awk -v b="${1:-0}" 'BEGIN{if(b>=1073741824)printf "%.1f GB",b/1073741824; else if(b>=1048576)printf "%.1f MB",b/1048576; else if(b>=1024)printf "%d KB",b/1024; else printf "%d B",b}'; }

MODEL_PID=$(pid_port "$PORT")
BRIDGE_PID=$(pid_port 8767)
MODEL_UP=no; BRIDGE_UP=no
curl -s -m 3 "$URL/health" 2>/dev/null | grep -q '"ok"' && MODEL_UP=yes
curl -s -m 3 "$BRIDGE/health" >/dev/null 2>&1 && BRIDGE_UP=yes

MODEL_NAME=(-); CTX=-; METRICS=off; GEN=-; PREFILL=-; CACHED=-; TPS_WRITE=-; TPS_READ=-; TOOLS=-
if [ "$MODEL_UP" = yes ]; then
  read -r MODEL_NAME CTX METRICS < <(curl -s -m 5 "$URL/props" | python3 -c 'import json,os,sys
d = json.load(sys.stdin)
print(os.path.basename(d.get("model_path") or "-"),
      d.get("default_generation_settings", {}).get("n_ctx", "-"),
      "on" if d.get("endpoint_metrics") else "off")' 2>/dev/null || echo "- - off")
  TOOLS=$(curl -s -m 5 "$URL/tools" | python3 -c 'import json,sys; print(len(json.load(sys.stdin)))' 2>/dev/null || echo -)
  if [ "$METRICS" = on ]; then
    M=$(curl -s -m 5 "$URL/metrics" 2>/dev/null)
    GEN=$(echo "$M" | awk '/^llamacpp:tokens_predicted_total/{printf "%d", $2}')
    PREFILL=$(echo "$M" | awk '/^llamacpp:prompt_tokens_total/{printf "%d", $2}')
    CACHED=$(echo "$M" | awk '/^llamacpp:prompt_tokens_cached_total/{printf "%d", $2}')
    # Rates from the counters, not the gauge: the gauge reads 0 whenever the server is idle.
    TPS_WRITE=$(echo "$M" | awk '/^llamacpp:tokens_predicted_total /{t=$2} /^llamacpp:tokens_predicted_seconds_total /{s=$2} END{if(s>0)printf "%.1f", t/s}')
    TPS_READ=$(echo "$M" | awk '/^llamacpp:prompt_tokens_total /{t=$2} /^llamacpp:prompt_seconds_total /{s=$2} END{if(s>0)printf "%.1f", t/s}')
  fi
fi

PRIMER=missing; PRIMER_DETAIL=-
if [ -f slots/primer-key.json ]; then
  read -r PRIMER PRIMER_DETAIL < <(python3 -c 'import json,os,sys
def human(b):
    for unit in ("B", "KB", "MB", "GB"):
        if b < 1024 or unit == "GB":
            return "%.0f %s" % (b, unit) if unit == "B" else "%.1f %s" % (b, unit)
        b /= 1024.0
info = json.load(open("slots/primer-key.json"))
path = os.path.join("slots", info.get("file", ""))
size = os.path.getsize(path) if os.path.exists(path) else 0
print("ready" if size else "broken", "%s tokens, %s" % (info.get("tokens", "?"), human(size)))' 2>/dev/null || echo "broken - ")
fi

LOG_TOTAL=$(du -cb server.log alterego-run-linux/server.log codemode-run/gateway.log warm-primer.log 2>/dev/null | awk 'END{print $1+0}')
FREE_GB=$(df -Pm . 2>/dev/null | awk 'NR==2{printf "%.0f", $4/1024}')
VERDICT=healthy
if [ "$MODEL_UP" != yes ]; then
  VERDICT=down
elif [ "$PRIMER" != ready ] || [ "$TOOLS" = "-" ]; then
  VERDICT=degraded
fi

if [ "$JSON" = 1 ]; then
  printf '{"version":"%s","model_up":%s,"bridge_up":%s,"model":"%s","ctx":"%s","tools":"%s","primer":"%s","metrics":"%s","generated":"%s","prefill":"%s","cached":"%s","tps_write":"%s","tps_read":"%s","logs_bytes":%s,"disk_free_gb":%s,"verdict":"%s"}\n' \
    "$(cat VERSION 2>/dev/null || echo unversioned)" \
    "$([ "$MODEL_UP" = yes ] && echo true || echo false)" \
    "$([ "$BRIDGE_UP" = yes ] && echo true || echo false)" \
    "$MODEL_NAME" "$CTX" "$TOOLS" "$PRIMER" "$METRICS" "$GEN" "$PREFILL" "$CACHED" "$TPS_WRITE" "$TPS_READ" \
    "${LOG_TOTAL:-0}" "${FREE_GB:-0}" "$VERDICT"
  [ "$VERDICT" = healthy ] && exit 0; [ "$VERDICT" = down ] && exit 1; exit 2
fi

printf 'llamachat %s\n' "$(cat VERSION 2>/dev/null || echo unversioned)"
if [ "$MODEL_UP" = yes ]; then
  printf '  model     up    %s\n' "$MODEL_NAME"
  printf '            ctx %s  pid %s  rss %s MB  cpu %s%%\n' "$CTX" "$MODEL_PID" "$(rss_mb "$MODEL_PID" || echo -)" "$(cpu_pct "$MODEL_PID" || echo -)"
  if [ "$METRICS" = on ]; then
    printf '  counters  %s generated, %s prefill (%s from cache)\n' "$GEN" "$PREFILL" "$CACHED"
  else
    printf '  counters  off (start llama-server with --metrics to collect them)\n'
  fi
  [ -n "$TPS_WRITE" ] && printf '  speed     %s tok/s writing, %s tok/s reading (since start)\n' "$TPS_WRITE" "$TPS_READ"
  printf '  tools     %s exposed by the gateway\n' "$TOOLS"
else
  printf '  model     DOWN  nothing answers on %s\n' "$URL"
fi
if [ "$BRIDGE_UP" = yes ]; then
  printf '  bridge    up    127.0.0.1:8767  pid %s  rss %s MB\n' "$BRIDGE_PID" "$(rss_mb "$BRIDGE_PID" || echo -)"
else
  printf '  bridge    DOWN  nothing answers on 127.0.0.1:8767\n'
fi
printf '  primer    %-7s %s\n' "$PRIMER" "$PRIMER_DETAIL"
printf '  logs      %s in server/gateway/warm logs\n' "$(human "${LOG_TOTAL:-0}")"
printf '  disk      %s GB free here\n' "${FREE_GB:-0}"
printf '  verdict   %s\n' "$VERDICT"
[ "$VERDICT" = healthy ] && exit 0; [ "$VERDICT" = down ] && exit 1; exit 2
