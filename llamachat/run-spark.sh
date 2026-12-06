#!/bin/bash
# llama-server: Spark-X2.6-4B + Llama Chat web UI + codemode tools, on 127.0.0.1:$SPARK_PORT (default 8080).
# Expects, next to this script: llama-b12921/ (llama.cpp release), the GGUF model,
# spark-chat-template.jinja (from build-template.py), mcp-servers.json, ui-config.json.
#
# Machine-specific sizes go in an optional spark.env next to this script, e.g.
#   SPARK_PORT=8081  SPARK_CTX=32768  SPARK_THREADS=3  SPARK_BATCH_THREADS=3
# Defaults are for a 6-core / 12-vCPU VM: there 12 threads stalled whenever the desktop
# took a slice of CPU (0.3-2 tok/s), while 8 stayed steady. Use fewer threads than cores.
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && . ./spark.env
PORT=${SPARK_PORT:-8080}
CTX=${SPARK_CTX:-156000}
THREADS=${SPARK_THREADS:-8}
BATCH_THREADS=${SPARK_BATCH_THREADS:-$THREADS}
# llama.cpp build: SPARK_BIN (default the b12921 release). DSpark speculative decoding needs a
# build with llama.cpp PR #31372 and a SPARK_DRAFT drafter, e.g. in spark.env:
#   SPARK_BIN=./llama-dspark/build/bin/llama-server
#   SPARK_DRAFT=drafters/dspark-Paretrix-Balanced.gguf
#   SPARK_DRAFT_ARGS="--spec-draft-p-min 0.5 --spec-draft-n-max 4"   (best measured on a 4-core CPU)
BIN=${SPARK_BIN:-./llama-b12921/llama-server}
DRAFT=()
[ -n "${SPARK_DRAFT:-}" ] && DRAFT=(-md "$SPARK_DRAFT" --spec-type draft-dspark --spec-draft-sampling greedy ${SPARK_DRAFT_ARGS:---spec-draft-p-min 0.5 --spec-draft-n-max 4})
# Optional overrides used by bench/bench_config.sh (missing file = defaults)
MODEL=$(cat spark-model 2>/dev/null || echo Spark-X2.6-4B-Q4_K_M.gguf)
# slots/: warm-primer.py saves the prefilled primer here and start-llamachat.sh restores it, so
# the first question does not re-read ~2,000 tokens (a minute on a 4-core CPU) on every start.
mkdir -p slots
# Thinking channel. The chat template turns it on (effort "high") unless the client says
# otherwise, and the web UI never says otherwise: every answer then pays for thinking tokens
# at ~6 tokens/second. SPARK_THINKING=1 turns it back on for clients that want it.
THINK=()
[ "${SPARK_THINKING:-0}" = 1 ] || THINK=(--reasoning off)
# Extra llama-server flags: spark.env SPARK_EXTRA_ARGS (e.g. "-nr") wins over spark-extra-args,
# which stays as the bench/config override file.
EXTRA=${SPARK_EXTRA_ARGS:-$(cat spark-extra-args 2>/dev/null)}
# Everything that has to be true before llama.cpp starts: model, build, template, configs.
# One readable report instead of a llama.cpp "failed to load model" wall.
./preflight.sh --quiet || { echo "run-spark.sh: fix the problems above (./preflight.sh says which)" >&2; exit 1; }
# The marker lets stop-llamachat.sh find this install's tool gateway without matching names.
export LLAMACHAT_GATEWAY="$PWD"
exec "$BIN" -m "$MODEL" --host 127.0.0.1 --port "$PORT" "${DRAFT[@]}" \
  -c "$CTX" -t "$THREADS" -tb "$BATCH_THREADS" -fa on -np 1 --slot-save-path "$PWD/slots" \
  --jinja --chat-template-file "$PWD/spark-chat-template.jinja" --reasoning-format deepseek "${THINK[@]}" \
  --mcp-servers-config "$PWD/mcp-servers.json" --ui-config-file "$PWD/ui-config.json" \
  --metrics $EXTRA
