#!/bin/bash
# Terminal chat with Spark-X2.6 (llama-server :8080), tools via codemode -> AlterEgo bridge (:8767).
#   ./chat.sh                 interactive chat
#   ./chat.sh -p "question"   one question
#   ./chat.sh --think         turn the model's thinking back on (off by default)
cd "$(dirname "$(readlink -f "$0")")" || exit 1
[ -f spark.env ] && { set -a; . ./spark.env; set +a; }
export LLAMA_URL="http://127.0.0.1:${SPARK_PORT:-8080}/v1/chat/completions"
export LLAMA_TOOLS_TARGET=codemode
exec "${AGENT_DIR:-$HOME/spark-test/alterego-pc-agent}/.venv/bin/python" llama_alterego.py "$@"
