#!/bin/bash
# A/B one llama-server configuration: restart spark-llama with extra args and/or another
# model file, then run spec_bench.py (4 fixed tool-calling questions, temperature 0).
#   bench/bench_config.sh LABEL "extra llama-server args" [model.gguf]
#   bench/bench_config.sh baseline ""
#   bench/bench_config.sh q4_0 "" Spark-X2.6-4B-Q4_0.gguf
# Leaves spark-model / spark-extra-args in place: delete both and restart to go back.
export XDG_RUNTIME_DIR=/run/user/$(id -u)
HERE=$(dirname "$(readlink -f "$0")")
cd "$HERE/.." || exit 1
[ -f spark.env ] && . ./spark.env
export LLAMA_BASE="http://127.0.0.1:${SPARK_PORT:-8080}"
label=$1; extra=$2; model=${3:-}
if [ -n "$extra" ]; then printf '%s' "$extra" > spark-extra-args; else rm -f spark-extra-args; fi
if [ -n "$model" ]; then printf '%s' "$model" > spark-model; else rm -f spark-model; fi
# Restart whichever way this machine runs llama-server: the user service if it is
# installed, otherwise the same start/stop scripts the desktop button uses.
if systemctl --user cat spark-llama.service >/dev/null 2>&1; then
  systemctl --user restart spark-llama.service
else
  ./stop-llamachat.sh >/dev/null 2>&1
  LLAMACHAT_NO_BROWSER=1 ./start-llamachat.sh >/dev/null 2>&1
fi
sleep 4; for i in $(seq 1 90); do curl -s -m 2 $LLAMA_BASE/health 2>/dev/null | grep -q '"ok"' && break; sleep 2; done
curl -s -m 2 $LLAMA_BASE/health | grep -q '"ok"' || { echo "[$label] server failed to start"; exit 1; }
python3 "$HERE/spec_bench.py" "$label"
