"""Replay what Llama Chat does on 127.0.0.1:$SPARK_PORT (spark.env; 8081 on the desktop):
system message from the server's
ui-config, tools from GET /tools, model turns via /v1/chat/completions (thinking off),
tool calls via POST /tools. Usage: python3 ui_sim.py "question" """
import json, os, sys, time, urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import sparkenv  # noqa: E402

B = os.environ.get("LLAMA_BASE", sparkenv.base())


def req(path, body=None):
    r = urllib.request.Request(B + path, data=None if body is None else json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=600))


# --no-system: send no system message, like a browser whose saved settings have none
# (the primer then has to come from the server's chat template).
# --system-file PATH: send that file as the system message (e.g. the primer, for a model
# whose chat template does not carry it).
if sys.argv[1] == "--no-system":
    system, question = None, sys.argv[2]
elif sys.argv[1] == "--system-file":
    system, question = open(sys.argv[2]).read(), sys.argv[3]
else:
    question = sys.argv[1]
    system = req("/props").get("ui_settings", {}).get("systemMessage")
tools = [t["definition"] for t in req("/tools")]
msgs = ([{"role": "system", "content": system}] if system else []) + [{"role": "user", "content": question}]
print("tools offered:", [t["function"]["name"] for t in tools])
for turn in range(10):
    t0 = time.time()
    d = req("/v1/chat/completions", {"messages": msgs, "tools": tools, "max_tokens": 1024,
                                     "chat_template_kwargs": {"enable_thinking": False}})
    m = d["choices"][0]["message"]
    tcs = m.get("tool_calls") or []
    reasoning = len(m.get("reasoning_content") or "")
    print(f"[turn {turn + 1}: {time.time() - t0:.1f}s, prompt {d['usage']['prompt_tokens']} tok, reasoning {reasoning} chars]")
    if not tcs:
        print("assistant:", (m.get("content") or "").strip())
        break
    msgs.append({"role": "assistant", "content": m.get("content") or "", "tool_calls": tcs})
    for tc in tcs:
        name = tc["function"]["name"]
        args = json.loads(tc["function"]["arguments"])
        print(f"  tool {name}:", json.dumps(args)[:400])
        out = req("/tools", {"tool": name, "params": args})
        text = out.get("plain_text_response") or out.get("error") or json.dumps(out)
        print("   ->", str(text)[:300].replace("\n", " "))
        msgs.append({"role": "tool", "tool_call_id": tc.get("id", ""), "content": str(text)})
