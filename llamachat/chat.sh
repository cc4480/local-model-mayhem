#!/bin/bash
# Terminal chat with Spark-X2.6 (llama-server :8080), tools via codemode -> AlterEgo bridge (:8767).
#   ./chat.sh                 interactive chat
#   ./chat.sh -p "question"   one question
#   ./chat.sh --think         turn the model's thinking back on (off by default)
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && { set -a; . ./spark.env; set +a; }
HERE=$(dirname "$(readlink -f "$0")")
export LLAMA_URL="http://127.0.0.1:${SPARK_PORT:-8080}/v1/chat/completions"
export LLAMA_TOOLS_TARGET=codemode
AGENT_DIR=${AGENT_DIR:-$HERE/alterego-pc-agent}
PY="$AGENT_DIR/.venv/bin/python"
[ -x "$PY" ] || { echo "chat.sh: no python at $PY (set AGENT_DIR)" >&2; exit 1; }
exec "$PY" llama_alterego.py "$@"
