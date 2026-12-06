#!/bin/bash
# doctor.sh - one-command health check for llamachat. Read-only: starts and stops nothing.
# Prints PASS / WARN / FAIL for every part and exits 1 if anything failed.
#
#   ./doctor.sh           quick checks (a few seconds)
#   ./doctor.sh --deep    also send one question that must go through codemode -> AlterEgo
#                         (slow on the 4-core desktop: 2-5 minutes)
cd "$(dirname "$(readlink -f "$0")")" || exit 1
HERE=$PWD
[ -f spark.env ] && { set -a; . ./spark.env; set +a; }
PORT=${SPARK_PORT:-8080}
BRIDGE=${PC_BRIDGE_PORT:-8767}
fail=0; warn=0; okc=0
DEEP=0
[ "$1" = "--deep" ] && DEEP=1   # read it now: the checks below reuse $1.. via set --
pass() { printf "  [32mPASS[0m %s\n" "$1"; okc=$((okc+1)); }
bad()  { printf "  [31mFAIL[0m %s\n" "$1"; fail=$((fail+1)); }
soft() { printf "  [33mWARN[0m %s\n" "$1"; warn=$((warn+1)); }
part() { printf "\n[1m%s[0m\n" "$1"; }

part "1. Settings and files"
if [ -f spark.env ]; then
  pass "spark.env found (port ${SPARK_PORT:-unset}, ctx ${SPARK_CTX:-unset}, threads ${SPARK_THREADS:-unset})"
else
  soft "no spark.env: run-spark.sh falls back to port 8080, the b12921 build and no DSpark"
fi
BIN=${SPARK_BIN:-./llama-b12921/llama-server}
MODEL=$(cat spark-model 2>/dev/null || echo Spark-X2.6-4B-Q4_K_M.gguf)
if [ -f "$MODEL" ]; then pass "model $MODEL ($(du -h "$MODEL" | cut -f1))"; else bad "model missing: $HERE/$MODEL"; fi
if [ -x "$BIN" ]; then
  pass "llama.cpp build: $BIN ($("$BIN" --version 2>&1 | head -1))"
else
  bad "llama-server missing or not executable: $BIN (set SPARK_BIN in spark.env)"
fi
if [ -n "${SPARK_DRAFT:-}" ]; then
  if [ -f "$SPARK_DRAFT" ]; then pass "DSpark drafter: $SPARK_DRAFT ($(du -h "$SPARK_DRAFT" | cut -f1))";
  else bad "DSpark drafter missing: $SPARK_DRAFT (set SPARK_DRAFT in spark.env, or unset it)"; fi
else
  soft "SPARK_DRAFT unset: no speculative decoding (slower, but it works)"
fi
missing=""
for f in spark-chat-template.jinja mcp-servers.json ui-config.json codemode/server.js \
         codemode/upstreams.json alterego-stdio.py alterego-pc-agent/.venv/bin/python; do
  [ -e "$f" ] || missing="$missing $f"
done
if [ -z "$missing" ]; then pass "codemode gateway, AlterEgo checkout and the chat template are in place";
else bad "missing:$missing"; fi
if command -v node >/dev/null 2>&1; then pass "node: $(node --version)"; else bad "node not found (codemode needs Node 20+)"; fi

part "2. AlterEgo bridge (127.0.0.1:$BRIDGE)"
health=$(curl -s -m 5 "http://127.0.0.1:$BRIDGE/health" 2>/dev/null)
if printf "%s" "$health" | grep -q '"ok":true'; then
  mode=$(printf "%s" "$health" | sed -n 's/.*"permission_mode":"\([^"]*\)".*/\1/p')
  pass "bridge is up (permission mode: ${mode:-unknown})"
else
  bad "bridge is not answering: ./start-llamachat.sh (see alterego-run-linux/server.log)"
fi
if [ -s alterego-run-linux/client_token ]; then pass "pairing token present"; else bad "no pairing token: the bridge is not paired (README, setup step 3)"; fi

part "3. Model server (127.0.0.1:$PORT)"
if curl -s -m 5 "http://127.0.0.1:$PORT/health" 2>/dev/null | grep -q '"ok"'; then
  pass "llama-server is up on port $PORT"
  info=$(curl -s -m 10 "http://127.0.0.1:$PORT/props" 2>/dev/null | python3 -c '
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    raise SystemExit(0)
ctx = (d.get("default_generation_settings") or {}).get("n_ctx") or 0
t = d.get("chat_template") or ""
print(int(ctx), len(t), 1 if "codemode" in t.lower() else 0)' 2>/dev/null)
  set -- $info
  ctx=${1:-0}; tlen=${2:-0}; primer=${3:-0}
  if [ "${ctx:-0}" -gt 0 ] && [ "${primer:-0}" = 1 ]; then
    pass "context $ctx tokens, chat template $tlen chars, codemode primer baked in"
  else
    bad "the served template has no codemode primer (run ./build-template.py, then restart)"
  fi
  slotline=$(python3 ./warm-primer.py --status 2>/dev/null)
  case "$slotline" in
    *STALE*)  soft "the saved primer no longer matches the template; ./warm-primer.py --create rebuilds it" ;;
    no\ saved*) soft "no saved primer yet: the first question pays ~60 s of prefill (./warm-primer.py --create)" ;;
    "")       soft "warm-primer.py did not answer" ;;
    *)        pass "primer slot cache ready ($slotline)" ;;
  esac
else
  bad "llama-server is not answering: ./start-llamachat.sh (see server.log)"
fi

part "4. Tools (codemode -> AlterEgo)"
if [ -f codemode-run/status.json ]; then
  st=$(python3 -c '
import json, time, os
d = json.load(open("codemode-run/status.json"))
age = max(0, int(time.time() - os.path.getmtime("codemode-run/status.json")))
tools = d.get("catalog", {}).get("tools") or 0
up = {k: bool(v.get("connected")) for k, v in (d.get("upstreams") or {}).items()}
print(tools, int(any(up.values())) if up else 0, age, ",".join(up) or "-")' 2>/dev/null)
  set -- $st
  tools=${1:-0}; live=${2:-0}; age=${3:-0}; names=${4:--}
  if [ "${tools:-0}" -gt 0 ]; then pass "tool catalog: $tools tools from $names (snapshot ${age}s old)";
  else bad "tool catalog is empty: the codemode gateway has not listed any tool"; fi
  if [ "${live:-0}" = 1 ]; then pass "an upstream was connected during the last tool call";
  else soft "no upstream was connected in that snapshot (it is written only while a tool call runs)"; fi
else
  soft "no codemode-run/status.json yet: ask one question in Llama Chat, then run ./doctor.sh again"
fi
if [ -s codemode/upstreams.json ] && grep -q alterego codemode/upstreams.json; then
  pass "codemode/upstreams.json defines the alterego upstream"
else
  bad "codemode/upstreams.json does not define the alterego upstream"
fi

part "5. Web search (SearXNG)"
if [ -n "${SEARXNG_URL:-}" ] && curl -s -m 5 -o /dev/null "${SEARXNG_URL}/search?q=test&format=json" 2>/dev/null; then
  pass "SearXNG answers on $SEARXNG_URL"
else
  soft "SearXNG not answering at ${SEARXNG_URL:-<unset>}: only AlterEgo web_search is affected"
fi

part "6. Desktop button"
seen=0
for f in "$HOME/Desktop/llamachat.desktop" "$HOME/.local/share/applications/llamachat.desktop"; do
  if [ -f "$f" ]; then
    seen=1
    if grep -q "Exec=$HERE/start-llamachat.sh" "$f"; then pass "launcher $f starts this folder";
    else soft "$f starts a different folder (re-run ./install-launcher.sh)"; fi
  fi
done
[ "$seen" = 1 ] || soft "no desktop launcher found (run ./install-launcher.sh)"

part "7. Ready to start (preflight)"
if pf=$(./preflight.sh --quiet 2>&1); then
  pass "preflight: settings, model, build, template and JSON configs validate"
else
  printf "%s\n" "$pf" | sed "s/^/      /"
  bad "preflight failed: the items above stop start-llamachat.sh too"
fi

part "8. Disk"
pass "$(du -sh . 2>/dev/null | cut -f1) used here, $(df -h . | awk 'NR==2 {print $4}') free on the filesystem"

if [ "$DEEP" = 1 ]; then
  part "9. Deep check: one question through the whole tool path"
  echo "  asking the model something that needs an AlterEgo tool (this takes minutes)..."
  out=$(./chat.sh -p "Use a tool to find how many seconds this computer has been up, then answer in one line." 2>&1)
  printf "%s\n" "$out" | tail -12 | sed "s/^/    /"
  if printf "%s" "$out" | grep -q "🔧"; then
    if printf "%s" "$out" | grep -q "alterego\."; then
      pass "the model ran a codemode program that called an AlterEgo tool and got the result back"
    else
      soft "the model called codemode_execute, but the program did not reach an AlterEgo tool"
    fi
  else
    bad "no tool call came back: see the transcript above and server.log"
  fi
fi

printf "\n"
if [ "$fail" -eq 0 ]; then
  printf "[32mREADY[0m - %d checks passed, %d warnings, 0 failures.\n" "$okc" "$warn"
  [ "$warn" -eq 0 ] || printf "The warnings above are optional parts; chat and tools work without them.\n"
  printf "Open http://127.0.0.1:%s in the browser, or run ./chat.sh\n" "$PORT"
else
  printf "[31mNOT READY[0m - %d failure(s), %d warning(s), %d passed.\n" "$fail" "$warn" "$okc"
  printf "Fix the FAIL lines above, then run ./start-llamachat.sh.\n"
fi
exit $(( fail > 0 ? 1 : 0 ))
