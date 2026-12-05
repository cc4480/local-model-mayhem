"""Repeatable tool-calling speed benchmark for llama-server on 127.0.0.1:$SPARK_PORT
(spark.env; 8081 on the desktop).

Runs fixed questions through the same agent loop Llama Chat uses (tools from GET /tools,
tool calls via POST /tools, no client system message: the primer comes from the chat
template), at temperature 0 so every configuration produces the same text and only
the speed differs. Usage: python3 spec_bench.py LABEL
"""
import json, os, sys, time, urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import sparkenv  # noqa: E402

B = os.environ.get("LLAMA_BASE", sparkenv.base())
QUESTIONS = [
    "What is the date and time right now?",
    "How much free disk space is there, and what OS is this?",
    "What is the biggest file in my spark-test folder?",
    "Which files in spark-test mention llama-server?",
]


def req(path, body=None):
    r = urllib.request.Request(B + path, data=None if body is None else json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=900))


label = sys.argv[1] if len(sys.argv) > 1 else "run"
tools = [t["definition"] for t in req("/tools")]
tot = dict(gen_n=0, gen_ms=0.0, read_n=0, read_ms=0.0, draft=0, acc=0, wall=0.0, turns=0)
for q in QUESTIONS:
    msgs = [{"role": "user", "content": q}]
    t0, turns, answer = time.time(), 0, "(no final answer)"
    for _ in range(6):
        d = req("/v1/chat/completions", {"messages": msgs, "tools": tools, "max_tokens": 512,
                                         "temperature": 0,
                                         "chat_template_kwargs": {"enable_thinking": False}})
        t, m = d["timings"], d["choices"][0]["message"]
        turns += 1
        tot["gen_n"] += t["predicted_n"]; tot["gen_ms"] += t["predicted_ms"]
        tot["read_n"] += t["prompt_n"]; tot["read_ms"] += t["prompt_ms"]
        tot["draft"] += t.get("draft_n", 0); tot["acc"] += t.get("draft_n_accepted", 0)
        tcs = m.get("tool_calls") or []
        if not tcs:
            answer = " ".join((m.get("content") or "").split())
            break
        msgs.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": tcs})
        for tc in tcs:
            out = req("/tools", {"tool": tc["function"]["name"],
                                 "params": json.loads(tc["function"]["arguments"])})
            msgs.append({"role": "tool", "tool_call_id": tc.get("id", ""),
                         "content": str(out.get("plain_text_response") or out.get("error") or json.dumps(out))})
    wall = time.time() - t0
    tot["wall"] += wall; tot["turns"] += turns
    print(f"  {q[:52]:52} {turns} turns {wall:6.1f}s  -> {answer[:110]}")

gen = tot["gen_n"] / (tot["gen_ms"] / 1000)
read = tot["read_n"] / (tot["read_ms"] / 1000)
spec = f" | drafts accepted {tot['acc']}/{tot['draft']}" if tot["draft"] else ""
print(f"[{label}] write {gen:5.1f} tok/s ({tot['gen_n']} tok, {tot['gen_ms'] / 1000:.0f}s)"
      f" | read {read:5.1f} tok/s ({tot['read_n']} tok, {tot['read_ms'] / 1000:.0f}s)"
      f" | {tot['turns']} turns | total {tot['wall']:.0f}s{spec}")
