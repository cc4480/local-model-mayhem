#!/usr/bin/env python3
"""Stop paying for the same prefill on every start.

llama-server needs 60-80 s to read the ~2,000-token code-mode primer on this CPU, and
that work is identical on every start. llama-server can dump the computed state of a
slot to disk (--slot-save-path) and load it again, so this script builds the primer
once and then restores it in about a tenth of a second.

  ./warm-primer.py --restore   load the saved slot if it matches the current primer
  ./warm-primer.py --create    prefill the primer and save the slot (60-80 s, background)
  ./warm-primer.py             restore, or create when there is nothing to restore
  ./warm-primer.py --status    say what is cached and whether it still matches

The cache key is the model's chat template plus the tool schemas, so editing the
primer or the gateway's tools makes the old slot stale instead of silently wrong.
"""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sparkenv  # noqa: E402  (SPARK_PORT; 8080 is SearXNG on the desktop)

BASE = sparkenv.base()
SLOTS = os.path.join(HERE, "slots")
TEMPLATE = os.path.join(HERE, "spark-chat-template.jinja")
KEYFILE = os.path.join(SLOTS, "primer-key.json")
TOOLSFILE = os.path.join(SLOTS, "tools.json")
POST_TIMEOUT = 600


def node_bin():
    for cand in (os.environ.get("NODE"), shutil.which("node"),
                 os.path.expanduser("~/.nvm/versions/node/v22.23.5/bin/node")):
        if cand and os.path.exists(cand):
            return cand
    return None


def gateway_tools():
    """The two tool schemas exactly as the gateway publishes them."""
    node = node_bin()
    if not node:
        return None
    env = dict(os.environ, CODEMODE_EXPOSE=os.environ.get("CODEMODE_EXPOSE", "execute,search"),
               CODEMODE_SCOPE=os.environ.get("CODEMODE_SCOPE", "off"))
    proc = subprocess.Popen([node, "codemode-expose.mjs", node, "codemode/server.js"], cwd=HERE,
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL, text=True, env=env)
    try:
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                     "params": {"protocolVersion": "2024-11-05", "capabilities": {},
                                                "clientInfo": {"name": "warm", "version": "0"}}}) + "\n")
        proc.stdin.write(json.dumps({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}) + "\n")
        proc.stdin.flush()
        deadline = time.time() + 60
        while time.time() < deadline:
            line = proc.stdout.readline()
            if not line:
                return None
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get("id") == 2:
                return [{"type": "function",
                         "function": {"name": t["name"],
                                      "description": t.get("description", ""),
                                      "parameters": t.get("inputSchema", {"type": "object"})}}
                        for t in msg["result"]["tools"]]
        return None
    finally:
        proc.kill()


def post(path, body, timeout=POST_TIMEOUT):
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    return urllib.request.urlopen(req, timeout=timeout).read().decode()


def fingerprint():
    """Hash of everything the primer prefill depends on."""
    h = hashlib.sha1()
    with open(TEMPLATE, "rb") as fh:
        h.update(fh.read())
    if os.path.exists(TOOLSFILE):
        with open(TOOLSFILE, "rb") as fh:
            h.update(fh.read())
    return h.hexdigest()[:16]


def saved():
    try:
        with open(KEYFILE) as fh:
            info = json.load(fh)
    except (OSError, ValueError):
        return None
    path = os.path.join(SLOTS, info.get("file", ""))
    if not os.path.exists(path):
        return None
    info["path"] = path
    info["stale"] = info.get("key") != fingerprint()
    return info


def restore():
    info = saved()
    if not info or info["stale"]:
        return False
    t0 = time.time()
    out = post("/slots/0?action=restore", {"filename": info["file"]})
    print("restored %s tokens in %.2fs (%s)"
          % (info.get("tokens", "?"), time.time() - t0, out.strip()[:120]))
    return True


def create():
    tools = gateway_tools()
    if tools is None:
        print("could not read the tool schemas from the gateway")
        return False
    os.makedirs(SLOTS, exist_ok=True)
    with open(TOOLSFILE, "w") as fh:
        json.dump(tools, fh)
    body = {"messages": [{"role": "user", "content": "hi"}], "max_tokens": 1,
            "temperature": 0, "tools": tools,
            "chat_template_kwargs": {"enable_thinking": False}}
    t0 = time.time()
    out = json.loads(post("/v1/chat/completions", body))
    n = out["timings"]["prompt_n"]
    took = time.time() - t0
    print("prefilled %d tokens in %.1fs (%.1f tok/s)" % (n, took, n / max(took, 1e-9)))
    name = "primer-%s.bin" % fingerprint()
    saved_reply = json.loads(post("/slots/0?action=save", {"filename": name}))
    held = saved_reply.get("n_saved", n)   # tokens actually in the slot, not just the new ones
    with open(KEYFILE, "w") as fh:
        json.dump({"file": name, "key": fingerprint(), "tokens": held,
                   "taken_s": round(took, 1), "tools": [t["function"]["name"] for t in tools]}, fh)
    for other in os.listdir(SLOTS):   # keep only the slot that matches the current primer
        if other.startswith("primer") and other.endswith(".bin") and other != name:
            os.remove(os.path.join(SLOTS, other))
    print("saved %s (%.0f MB)" % (name, os.path.getsize(os.path.join(SLOTS, name)) / 1e6))
    return True


def status():
    info = saved()
    if not info:
        print("no saved primer; the next start pays the full prefill")
        return 0
    size = os.path.getsize(info["path"]) / 1e6
    print("%s: %s tokens, %.0f MB, saved %.1fs of prefill%s"
          % (info["file"], info.get("tokens", "?"), size, info.get("taken_s", 0),
             "  [STALE: primer or tools changed, run --create]" if info["stale"] else ""))
    return 0


def main():
    args = sys.argv[1:]
    if "--status" in args:
        return status()
    if "--create" in args:
        return 0 if create() else 1
    if restore():
        return 0
    if "--restore" in args:
        print("no saved primer to restore")
        return 3
    return 0 if create() else 1


if __name__ == "__main__":
    sys.exit(main())