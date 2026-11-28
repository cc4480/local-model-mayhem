#!/usr/bin/env python3
"""mcpn-proxy: local MCP3 bridge for Local Model Mayhem.

Listens on 127.0.0.1:8090, speaks JSON-RPC 2.0 over HTTP, and forwards
``tools/list`` + ``tools/call`` to the AlterEgo PC bridge on 127.0.0.1:8765.

Port of the former ``mcpn-proxy.mjs``. Deliberately stdlib-only (``http.server``)
so it carries no dependency of its own and packs down to nothing.

Environment: PC_BRIDGE_MCP_URL overrides the bridge endpoint.
"""
from __future__ import annotations

import json
import os
import re
import sys
import threading
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = "127.0.0.1"
PORT = 8090
BRIDGE_URL = (os.environ.get("PC_BRIDGE_MCP_URL") or "http://127.0.0.1:8765/mcp").rstrip("/")
TOKEN_FILE = Path(os.environ.get("APPDATA") or "") / "pc-mcp-bridge" / "session_token"

# Bounded so a runaway client cannot exhaust memory.
MAX_BODY = 8 * 1024 * 1024

_session_id: str | None = None
_session_lock = threading.Lock()


class BridgeError(RuntimeError):
    pass


def read_token() -> str:
    raw = json.loads(TOKEN_FILE.read_text(encoding="utf-8"))
    first = raw[0] if isinstance(raw, list) else raw
    token = first if isinstance(first, str) else (first or {}).get("token")
    if not token:
        raise BridgeError(f"No bridge token in {TOKEN_FILE}")
    return token


def parse_body(text: str):
    """Accept plain JSON, or the SSE `data:` envelope some servers return."""
    trimmed = (text or "").strip()
    if not trimmed:
        return None
    try:
        return json.loads(trimmed)
    except ValueError:
        pass
    chunks = [line[5:].strip() for line in re.split(r"\r?\n", trimmed) if line.startswith("data:")]
    for chunk in reversed(chunks):
        try:
            return json.loads(chunk)
        except ValueError:
            continue
    return None


def bridge_post(payload: dict, sid: str | None):
    token = read_token()
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": "Bearer " + token,
    }
    if sid:
        headers["mcp-session-id"] = sid
    req = urllib.request.Request(BRIDGE_URL, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            status, text, new_sid = resp.status, resp.read().decode("utf-8", "replace"), resp.headers.get("mcp-session-id")
    except urllib.error.HTTPError as exc:
        raise BridgeError(f"bridge HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:200]}") from exc
    if not (200 <= status < 300):
        raise BridgeError(f"bridge HTTP {status}: {text[:200]}")
    return {"sid": new_sid or sid, "body": parse_body(text)}


def ensure_session() -> str:
    global _session_id
    with _session_lock:
        if _session_id:
            return _session_id
        init = bridge_post(
            {
                "jsonrpc": "2.0",
                "id": 1,
                "method": "initialize",
                "params": {
                    "protocolVersion": "2025-06-18",
                    "capabilities": {},
                    "clientInfo": {"name": "mcpn-proxy", "version": "1.0"},
                },
            },
            None,
        )
        sid = init["sid"]
        if not sid:
            raise BridgeError("bridge did not return mcp-session-id")
        bridge_post({"jsonrpc": "2.0", "method": "notifications/initialized"}, sid)
        _session_id = sid
        return sid


def bridge_call(method: str, params: dict):
    global _session_id
    ensure_session()
    req_id = int.from_bytes(os.urandom(4), "big") % 1_000_000 + 1
    try:
        out = bridge_post({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}, _session_id)
    except (BridgeError, urllib.error.URLError, OSError):
        # A stale session is the common case after a bridge restart.
        with _session_lock:
            _session_id = None
        ensure_session()
        out = bridge_post({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params}, _session_id)
    body = out.get("body")
    if not body:
        raise BridgeError("bridge returned no JSON-RPC body")
    if isinstance(body, dict) and body.get("error"):
        err = body["error"]
        code = err.get("code", "") if isinstance(err, dict) else ""
        message = err.get("message", "unknown") if isinstance(err, dict) else str(err)
        raise BridgeError(f"bridge JSON-RPC error {code}: {message}")
    return body.get("result", body) if isinstance(body, dict) else body


class Handler(BaseHTTPRequestHandler):
    server_version = "mcpn-proxy/1.0"

    def _json(self, code: int, obj) -> None:
        body = json.dumps(obj).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):  # keep stdout quiet; the service is a sidecar
        pass

    def do_GET(self):
        if self.path.split("?")[0] in ("/health", "/"):
            self._json(200, {"ok": True, "service": "mcpn-proxy", "bridge": BRIDGE_URL, "session": bool(_session_id)})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_BODY:
            self._json(413, {"error": "request body too large"})
            return
        raw = self.rfile.read(length).decode("utf-8", "replace") if length else ""
        try:
            envelope = json.loads(raw or "{}")
            if not isinstance(envelope, dict):
                raise ValueError("not an object")
        except ValueError:
            self._json(400, {"error": "invalid JSON"})
            return
        method = str(envelope.get("method") or "")
        params = envelope.get("params") or {}
        if not isinstance(params, dict):
            params = {}
        req_id = envelope.get("id", 1)
        if method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        try:
            result = bridge_call(method, params)
            self._json(200, {"jsonrpc": "2.0", "id": req_id, "result": result})
        except Exception as exc:
            self._json(200, {"jsonrpc": "2.0", "id": req_id, "error": {"code": -32000, "message": str(exc)}})


def main() -> None:
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"mcpn-proxy listening on http://{HOST}:{PORT} -> {BRIDGE_URL}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
