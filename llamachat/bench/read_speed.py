"""Measure prompt-read latency on 127.0.0.1:$SPARK_PORT (spark.env; 8081 on the desktop):
a first turn, then a short follow-up
that only adds a few new tokens (the case that used to take ~4 s)."""
import json, os, sys, urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import sparkenv  # noqa: E402


def chat(msgs):
    r = urllib.request.Request(
        os.environ.get("LLAMA_BASE", sparkenv.base()) + "/v1/chat/completions", headers={"Content-Type": "application/json"},
        data=json.dumps({"messages": msgs, "max_tokens": 60,
                         "chat_template_kwargs": {"enable_thinking": False}}).encode())
    return json.load(urllib.request.urlopen(r, timeout=300))


msgs = [{"role": "user", "content": "Name three planets."}]
for label, extra in (("first turn", None), ("follow-up 1", "And two more?"), ("follow-up 2", "Which is largest?")):
    if extra:
        msgs += [{"role": "user", "content": extra}]
    d = chat(msgs)
    t = d["timings"]
    print(f"{label:12}: read {t['prompt_n']:4d} new tok in {t['prompt_ms'] / 1000:5.2f}s "
          f"({t['prompt_per_second']:5.0f} tok/s) | write {t['predicted_per_second']:4.1f} tok/s")
    msgs.insert(len(msgs), {"role": "assistant", "content": d["choices"][0]["message"]["content"]})
