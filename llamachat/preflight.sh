#!/bin/bash
# preflight.sh - is this folder ready to start?
#
# Reads spark.env exactly like the other scripts and checks the things that otherwise fail
# later as a llama.cpp wall of C++ or as a silent wrong port: the model and the build, the
# generated template, the JSON configs, the numbers in spark.env, and the disk.
#
#   ./preflight.sh           the report
#   ./preflight.sh --quiet   problems only; exit 1 when there are any
#
# start-llamachat.sh and run-spark.sh both use --quiet, so a broken setting never reaches
# a half-started app.
set -u
cd "$(dirname "$(readlink -f "$0")")" || exit 1
QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1
problems=0
warnings=0
say() { [ "$QUIET" = 1 ] || echo "preflight: $*"; }
bad() { echo "preflight: $*" >&2; problems=$((problems + 1)); }
warn() { [ "$QUIET" = 1 ] || echo "preflight: warning: $*"; warnings=$((warnings + 1)); }

[ -f spark.env ] && . ./spark.env
PORT=${SPARK_PORT:-8080}
CTX=${SPARK_CTX:-156000}
THREADS=${SPARK_THREADS:-8}
BATCH=${SPARK_BATCH_THREADS:-$THREADS}
BIN=${SPARK_BIN:-./llama-b12921/llama-server}
MODEL=$(cat spark-model 2>/dev/null || echo Spark-X2.6-4B-Q4_K_M.gguf)
CORES=$(nproc 2>/dev/null || echo 1)

is_int() { case $1 in '' | *[!0-9]*) return 1 ;; *) return 0 ;; esac; }
in_range() { is_int "$1" && [ "$1" -ge "$2" ] && [ "$1" -le "$3" ]; }
json_ok() { python3 -c 'import json,sys; json.load(open(sys.argv[1]))' "$1" 2>/dev/null; }

# --- the numbers in spark.env
in_range "$PORT" 1024 65535 || bad "SPARK_PORT must be 1024-65535 (got '$PORT')"
in_range "$CTX" 2048 1048576 || bad "SPARK_CTX must be 2048-1048576 (got '$CTX')"
in_range "$THREADS" 1 256 || bad "SPARK_THREADS must be 1-256 (got '$THREADS')"
is_int "$BATCH" || bad "SPARK_BATCH_THREADS must be a number (got '$BATCH')"
if is_int "$THREADS" && [ "$THREADS" -gt "$CORES" ]; then
  warn "SPARK_THREADS=$THREADS is more than the $CORES cores here; more threads is slower, not faster"
fi

# --- what has to exist
[ -f "$MODEL" ] || bad "model file missing: $MODEL (put the .gguf here and write its name into ./spark-model)"
[ -x "$BIN" ] || bad "llama-server missing or not executable: $BIN (set SPARK_BIN in spark.env)"
if [ -n "${SPARK_DRAFT:-}" ] && [ ! -f "${SPARK_DRAFT}" ]; then
  bad "DSpark drafter missing: $SPARK_DRAFT (fix SPARK_DRAFT in spark.env, or leave it unset)"
fi
if [ ! -f spark-chat-template.jinja ]; then
  bad "spark-chat-template.jinja missing: run ./build-template.py (make build)"
elif ! grep -q default_system spark-chat-template.jinja; then
  bad "spark-chat-template.jinja has no default_system block: rebuild it with ./build-template.py"
fi
[ -f ui-config.json ] || warn "ui-config.json missing: the UI falls back to its own defaults"

# --- configs that are easy to break by hand
for f in mcp-servers.json config/mcp-servers.example.json config/upstreams.example.json config/ui-config.json; do
  [ -f "$f" ] || continue
  json_ok "$f" || bad "$f is not valid JSON"
done

# --- the tool path
if [ -f mcp-servers.json ] && grep -q codemode mcp-servers.json; then
  command -v node >/dev/null || bad "node is required for the codemode tool gateway but was not found in PATH"
  [ -d codemode ] || warn "mcp-servers.json starts codemode but ./codemode is missing (README: external dependencies)"
  [ -f codemode-expose.mjs ] || bad "codemode-expose.mjs is missing: llama-server cannot start the gateway"
fi

# --- space for the model, the slot cache and the logs
free_mb=$(df -Pm . 2>/dev/null | awk 'NR==2{print $4}')
if is_int "${free_mb:-}" && [ "$free_mb" -lt 3000 ]; then
  warn "only ${free_mb} MB free in $PWD: slots/ alone can take 400 MB"
fi

if [ "$problems" -gt 0 ]; then
  echo "preflight: $problems problem(s), $warnings warning(s)" >&2
  exit 1
fi
say "ok ($warnings warning(s)): port $PORT, ctx $CTX, $THREADS threads, model $MODEL"
exit 0
