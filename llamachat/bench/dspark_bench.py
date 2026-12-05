"""Speculative-decoding benchmark: one llama-server per configuration on $LLAMA_BASE, five
fixed prompts (prose, code, JSON, codemode-style JS, math), thinking off, temperature 0,
so every configuration writes the same text and only the speed differs.

  python3 dspark_bench.py LABEL      (the server must already run with the config to test)
"""
import json, os, sys, urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import sparkenv  # noqa: E402

B = os.environ.get("LLAMA_BASE", sparkenv.base())
PROMPTS = {
    "prose": "Explain in about 120 words why the sky is blue.",
    "code": "Write a Python function that checks whether a string is a palindrome, with a docstring and two examples.",
    "json": "Return only a JSON array describing three fictional books, each with title, author, year and genres.",
    "codemode": "Write only the body of an async JavaScript function that calls `await alterego.list_dir({path: '/home/user'})`, sorts the files by size and returns the three largest names.",
    "math": "A train travels 120 km in 1.5 hours, then 200 km in 2.5 hours. What is its average speed? Show the steps briefly.",
}


def chat(prompt):
    body = {"messages": [{"role": "user", "content": prompt}], "max_tokens": 192, "temperature": 0,
            "chat_template_kwargs": {"enable_thinking": False}}
    r = urllib.request.Request(B + "/v1/chat/completions", data=json.dumps(body).encode(),
                               headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(r, timeout=900))["timings"]


label = sys.argv[1] if len(sys.argv) > 1 else "run"
chat("Say hi.")  # warm-up
tot_n = tot_ms = tot_draft = tot_acc = 0
for name, prompt in PROMPTS.items():
    t = chat(prompt)
    n, ms = t["predicted_n"], t["predicted_ms"]
    d, a = t.get("draft_n", 0), t.get("draft_n_accepted", 0)
    tot_n += n; tot_ms += ms; tot_draft += d; tot_acc += a
    acc = f" | drafts {a}/{d} ({100 * a / d:.0f}%)" if d else ""
    print(f"  {label:10} {name:9} {n:4d} tok  {n / (ms / 1000):5.2f} tok/s{acc}")
acc = f" | drafts accepted {tot_acc}/{tot_draft} ({100 * tot_acc / tot_draft:.0f}%)" if tot_draft else ""
print(f"[{label}] writing {tot_n / (tot_ms / 1000):.2f} tok/s over {tot_n} tokens{acc}")
