#!/usr/bin/env python3
"""Tool-calling test harness for the Spark-X2.6-4B llama-server endpoint.

Runs the full OpenAI-style loop: send prompt + tools -> model returns tool_calls
-> run them locally -> send results back -> model gives the final answer.

Usage:
  python3 test_tools.py                          # run all built-in scenarios
  python3 test_tools.py -s weather               # one scenario
  python3 test_tools.py -p "What's 17*23?"       # your own prompt
  python3 test_tools.py --effort high            # more thinking (slower)
  python3 test_tools.py --no-think               # disable the thinking channel
  python3 test_tools.py --stream                 # stream tokens as they arrive
  python3 test_tools.py --raw                    # dump raw JSON responses
"""
import argparse, ast, datetime, json, operator, os, sys, time, urllib.request

def _spark_port():
    """SPARK_PORT from the environment, else from spark.env next to this script, else 8080.
    On the desktop 8080 belongs to SearXNG, so defaulting blindly would hit the wrong server."""
    port = os.environ.get("SPARK_PORT")
    if port:
        return port
    env = os.path.join(os.path.dirname(os.path.abspath(__file__)), "spark.env")
    try:
        with open(env) as f:
            for line in f:
                line = line.split("#", 1)[0].strip()
                if line.startswith("SPARK_PORT="):
                    return line.split("=", 1)[1].strip().strip("'\"")
    except OSError:
        pass
    return "8080"

# Override with LLAMA_URL=http://127.0.0.1:<port>/v1/chat/completions on another machine.
URL = os.environ.get("LLAMA_URL", f"http://127.0.0.1:{_spark_port()}/v1/chat/completions")

# ---------------------------------------------------------------- tools ----
TOOLS = [
    {"type": "function", "function": {
        "name": "get_weather",
        "description": "Get the current weather for a city.",
        "parameters": {"type": "object", "properties": {
            "city": {"type": "string", "description": "City name, e.g. Paris"},
            "unit": {"type": "string", "enum": ["celsius", "fahrenheit"]}},
            "required": ["city"]}}},
    {"type": "function", "function": {
        "name": "calculator",
        "description": "Evaluate an arithmetic expression (+ - * / ** and parentheses).",
        "parameters": {"type": "object", "properties": {
            "expression": {"type": "string", "description": "e.g. (17*23)+4"}},
            "required": ["expression"]}}},
    {"type": "function", "function": {
        "name": "get_time",
        "description": "Get the current date and time, optionally for a UTC offset in hours.",
        "parameters": {"type": "object", "properties": {
            "utc_offset": {"type": "number", "description": "Hours from UTC, e.g. -5"}}}}},
]

FAKE_WEATHER = {"paris": (14, "light rain"), "tokyo": (9, "clear"),
                "new york": (3, "windy"), "cairo": (24, "sunny")}

_OPS = {ast.Add: operator.add, ast.Sub: operator.sub, ast.Mult: operator.mul,
        ast.Div: operator.truediv, ast.Pow: operator.pow, ast.USub: operator.neg,
        ast.Mod: operator.mod, ast.FloorDiv: operator.floordiv}

def _safe_eval(node):
    if isinstance(node, ast.Expression): return _safe_eval(node.body)
    if isinstance(node, ast.Constant) and isinstance(node.value, (int, float)): return node.value
    if isinstance(node, ast.BinOp): return _OPS[type(node.op)](_safe_eval(node.left), _safe_eval(node.right))
    if isinstance(node, ast.UnaryOp): return _OPS[type(node.op)](_safe_eval(node.operand))
    raise ValueError("unsupported expression")

def run_tool(name, args):
    if name == "get_weather":
        temp_c, cond = FAKE_WEATHER.get(str(args.get("city", "")).lower(), (18, "partly cloudy"))
        if args.get("unit") == "fahrenheit":
            return {"city": args.get("city"), "temperature": round(temp_c * 9 / 5 + 32), "unit": "fahrenheit", "conditions": cond}
        return {"city": args.get("city"), "temperature": temp_c, "unit": "celsius", "conditions": cond}
    if name == "calculator":
        return {"result": _safe_eval(ast.parse(str(args["expression"]), mode="eval"))}
    if name == "get_time":
        tz = datetime.timezone(datetime.timedelta(hours=float(args.get("utc_offset", 0))))
        return {"now": datetime.datetime.now(tz).isoformat(timespec="seconds")}
    return {"error": f"unknown tool {name}"}

# ------------------------------------------------------------ scenarios ----
SCENARIOS = {
    "weather":  ("What's the weather in Paris right now? Answer in Fahrenheit.", {"get_weather"}),
    "math":     ("Use the calculator: what is (1234 * 56) - 789?", {"calculator"}),
    "parallel": ("What's the weather in Tokyo and in Cairo?", {"get_weather"}),
    "chain":    ("Get the weather in New York, then use the calculator to convert the celsius temperature to kelvin.", {"get_weather", "calculator"}),
    "no_tool":  ("Say hi in one short sentence. Do not use any tools.", set()),
}

# ----------------------------------------------------------------- http ----
def post(body, stream):
    req = urllib.request.Request(URL, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    resp = urllib.request.urlopen(req, timeout=600)
    if not stream:
        return json.load(resp)
    # Reassemble a streamed response into the same shape as a non-streamed one.
    msg, calls, finish, timings = {"role": "assistant", "content": "", "reasoning_content": ""}, {}, None, {}
    for line in resp:
        line = line.decode().strip()
        if not line.startswith("data: ") or line == "data: [DONE]":
            continue
        chunk = json.loads(line[6:])
        timings = chunk.get("timings", timings)
        if not chunk.get("choices"):
            continue
        ch = chunk["choices"][0]
        d = ch.get("delta", {})
        if d.get("reasoning_content"):
            msg["reasoning_content"] += d["reasoning_content"]; print(f"\033[2m{d['reasoning_content']}\033[0m", end="", flush=True)
        if d.get("content"):
            msg["content"] += d["content"]; print(d["content"], end="", flush=True)
        for tc in d.get("tool_calls") or []:
            c = calls.setdefault(tc["index"], {"id": "", "type": "function", "function": {"name": "", "arguments": ""}})
            c["id"] += tc.get("id") or ""
            c["function"]["name"] += tc.get("function", {}).get("name") or ""
            c["function"]["arguments"] += tc.get("function", {}).get("arguments") or ""
        finish = ch.get("finish_reason") or finish
    print()
    if calls:
        msg["tool_calls"] = [calls[i] for i in sorted(calls)]
    return {"choices": [{"message": msg, "finish_reason": finish}], "timings": timings}

# ----------------------------------------------------------------- loop ----
def run(prompt, args, expect=None, max_turns=5):
    messages = [{"role": "user", "content": prompt}]
    called = []
    print(f"\n\033[1m▶ {prompt}\033[0m")
    for turn in range(max_turns):
        body = {"messages": messages, "tools": TOOLS, "tool_choice": "auto",
                "max_tokens": args.max_tokens, "stream": args.stream}
        if args.no_think:
            body["chat_template_kwargs"] = {"enable_thinking": False}
        else:
            body["reasoning_effort"] = args.effort
        t0 = time.time()
        d = post(body, args.stream)
        dt = time.time() - t0
        if args.raw:
            print(json.dumps(d, indent=2, ensure_ascii=False))
        choice = d["choices"][0]
        m = choice["message"]
        tps = (d.get("timings") or {}).get("predicted_per_second")
        print(f"  turn {turn+1}: finish={choice.get('finish_reason')}  {dt:.1f}s"
              + (f"  {tps:.1f} tok/s" if tps else "")
              + f"  reasoning={len(m.get('reasoning_content') or '')} chars")
        tcs = m.get("tool_calls") or []
        if not tcs:
            content = m.get("content") or ""
            if "<tool_call>" in content:
                print("  ⚠ model emitted <tool_call> text but the server did not parse it into tool_calls")
            print(f"  answer: {content.strip()}")
            break
        # Echo the assistant turn back exactly (incl. reasoning, which this template preserves).
        messages.append({"role": "assistant", "content": m.get("content") or "",
                         "reasoning_content": m.get("reasoning_content") or "", "tool_calls": tcs})
        for tc in tcs:
            name = tc["function"]["name"]
            raw_args = tc["function"]["arguments"]
            try:
                fargs = json.loads(raw_args) if isinstance(raw_args, str) else raw_args
                result = run_tool(name, fargs)
            except Exception as e:
                fargs, result = raw_args, {"error": str(e)}
            called.append(name)
            print(f"  🔧 {name}({json.dumps(fargs, ensure_ascii=False)}) -> {json.dumps(result)}")
            messages.append({"role": "tool", "tool_call_id": tc.get("id", ""), "content": json.dumps(result)})
    else:
        print(f"  ⚠ stopped after {max_turns} turns")
    if expect is not None:
        ok = set(called) == expect if expect else not called
        print(f"  {'✅ PASS' if ok else '❌ FAIL'}  expected tools {sorted(expect) or 'none'}, got {called or 'none'}")
        return ok
    return True

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--prompt")
    ap.add_argument("-s", "--scenario", choices=list(SCENARIOS))
    ap.add_argument("--effort", choices=["low", "high"], default="low")
    ap.add_argument("--no-think", action="store_true")
    ap.add_argument("--stream", action="store_true")
    ap.add_argument("--raw", action="store_true")
    ap.add_argument("--max-tokens", type=int, default=1024)
    args = ap.parse_args()
    if args.prompt:
        run(args.prompt, args)
        return
    names = [args.scenario] if args.scenario else list(SCENARIOS)
    results = {n: run(SCENARIOS[n][0], args, SCENARIOS[n][1]) for n in names}
    if len(results) > 1:
        print(f"\n{sum(results.values())}/{len(results)} passed: "
              + ", ".join(f"{n}={'ok' if r else 'FAIL'}" for n, r in results.items()))
    sys.exit(0 if all(results.values()) else 1)

if __name__ == "__main__":
    main()
