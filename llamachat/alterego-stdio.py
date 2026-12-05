#!/usr/bin/env python3
"""stdio <-> Streamable-HTTP relay for the AlterEgo bridge, so codemode can attach it as a
local stdio upstream (the way super-anything attaches alterego).

codemode treats every streamable-http upstream as a remote host that needs a scope
engagement before it dials it; a stdio upstream is a local process. codemode's per-call
scope checks still apply to every tool call either way. Standard library only.

Env: ALTEREGO_URL         bridge endpoint (default http://127.0.0.1:8767/mcp)
     ALTEREGO_TOKEN_FILE  bearer token file (default ./alterego-run-linux/client_token)
"""
import json, os, sys, urllib.error, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
URL = os.environ.get("ALTEREGO_URL", "http://127.0.0.1:8767/mcp")
TOKEN_FILE = os.environ.get("ALTEREGO_TOKEN_FILE", os.path.join(HERE, "alterego-run-linux", "client_token"))
state = {"session": None, "protocol": None}


def post(msg):
    """POST one JSON-RPC message; return (replies, http_status)."""
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream",
               "Authorization": "Bearer " + open(TOKEN_FILE).read().strip()}
    if state["session"]:
        headers["Mcp-Session-Id"] = state["session"]
    if state["protocol"]:
        headers["MCP-Protocol-Version"] = state["protocol"]
    req = urllib.request.Request(URL, data=json.dumps(msg).encode(), headers=headers, method="POST")
    try:
        resp = urllib.request.urlopen(req, timeout=900)
    except urllib.error.HTTPError as e:
        resp = e
    if resp.headers.get("Mcp-Session-Id"):
        state["session"] = resp.headers["Mcp-Session-Id"]
    status = getattr(resp, "status", None) or resp.code
    replies = []
    if "text/event-stream" in (resp.headers.get("Content-Type") or ""):
        # Read the stream event by event and stop at the answer to this request: the
        # server may keep the stream open afterwards, and waiting for it to close would
        # stall every call queued behind this one.
        data_lines = []
        for raw_line in resp:
            line = raw_line.decode("utf-8", "replace").rstrip("\r\n")
            if line.startswith("data:"):
                data_lines.append(line[5:].strip())
                continue
            if line or not data_lines:
                continue
            event = json.loads("\n".join(data_lines))
            data_lines = []
            replies.append(event)
            if "id" in msg and event.get("id") == msg.get("id") and ("result" in event or "error" in event):
                break
        if data_lines:
            replies.append(json.loads("\n".join(data_lines)))
        resp.close()
        return replies, status
    body = resp.read().decode("utf-8", "replace")
    if body.strip():
        try:
            data = json.loads(body)
            replies.extend(data if isinstance(data, list) else [data])
        except json.JSONDecodeError:
            pass
    return replies, status


for raw in sys.stdin:
    raw = raw.strip()
    if not raw:
        continue
    msg = json.loads(raw)
    has_id = "id" in msg and "method" in msg
    try:
        replies, status = post(msg)
        if has_id and not any(r.get("id") == msg["id"] for r in replies) and status >= 400:
            replies.append({"jsonrpc": "2.0", "id": msg["id"],
                            "error": {"code": -32000, "message": f"bridge answered HTTP {status}"}})
    except Exception as e:  # bridge down, bad token file, ...
        replies = [{"jsonrpc": "2.0", "id": msg["id"],
                    "error": {"code": -32000, "message": f"bridge unreachable: {e}"}}] if has_id else []
    for reply in replies:
        if msg.get("method") == "initialize" and isinstance(reply.get("result"), dict):
            state["protocol"] = reply["result"].get("protocolVersion")
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()
