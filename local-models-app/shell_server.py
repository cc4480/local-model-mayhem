#!/usr/bin/env python3
"""Local Models — standalone shell server.

Serves the built React UI and proxies to the llama.cpp engine running on this
PC. Port of the former zero-dependency ``server.mjs`` + ``mcp3-client.mjs``:
same routes, same response shapes, same 127.0.0.1:3210 bind — only the runtime
moved from Node to Flask so the whole control plane is Python.

Engine base is configurable so the same app works with the most recent
llama.cpp build or the Loop-9B build — whichever llama-server is live on
LLAMA_PORT.

Routes
    GET/POST  /api/settings          settings.json beside this file
    GET       /api/models            engine /v1/models passthrough
    POST      /api/chat              streaming proxy of the engine's chat
    GET       /api/engine/props      proxy of the engine's /props
    GET       /api/engine/models     router-mode /models passthrough
    POST      /api/engine/models/{load,unload}
    POST      /api/engine/restart    explicit, user-triggered engine restart
    GET       /api/bridge/health     live health call to the AlterEgo bridge
    GET       /api/mcp/{status,tools}
    POST      /api/mcp/{start,stop,call}
    *         /api/panel/<path>      transparent reverse proxy to the Flask panel
    GET       /*                     built UI (dist/) with SPA fallback

Environment: PORT, LLAMA_BASE, BRIDGE_BASE, PANEL_BASE.
"""
from __future__ import annotations

import json
import mimetypes
import os
import re
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from flask import Flask, Response, jsonify, request, stream_with_context

ROOT = Path(__file__).resolve().parent
DIST = ROOT / "dist"
SETTINGS_FILE = ROOT / "settings.json"

PORT = int(os.environ.get("PORT") or 3210)
LLAMA_BASE = os.environ.get("LLAMA_BASE") or "http://127.0.0.1:8080"
BRIDGE_BASE = os.environ.get("BRIDGE_BASE") or "http://127.0.0.1:8765"
# The Flask panel is an internal API service only. The React shell owns the UI;
# /api/panel/<path> is a transparent reverse proxy to it.
PANEL_BASE = (os.environ.get("PANEL_BASE") or "http://127.0.0.1:8770").rstrip("/")

# Loopback only: both the Host header (DNS rebinding) and the Origin header
# (CSRF) are checked before anything else runs. Local siblings — the panel on
# 8770 proxying this app, and the app itself — are allowed; anything else is not.
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".woff2": "font/woff2",
    ".map": "application/json",
    ".txt": "text/plain; charset=utf-8",
}

# 32 MB: large chat histories carry inlined attachments. Bounded so a hostile
# body cannot exhaust memory.
MAX_BODY = 32 * 1024 * 1024

app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = MAX_BODY


# --------------------------------------------------------------------------
# settings
# --------------------------------------------------------------------------

KV_TYPES = ("f16", "f8_e4m3", "q8_0", "q4_0")
RUNTIMES = ("wsl", "windows", "ollama", "external")

DEFAULT_BRIEF = "\n".join(
    [
        "You are a local assistant running on the user's own machine. Answer directly and usefully.",
        "",
        "When files are attached, you have READ-ONLY tools to inspect them \u2014 you cannot modify anything.",
        "To call a tool, end your reply with exactly one line in this form and nothing after it "
        "(your native <tool_call> format is also accepted):",
        'TOOL: read_file {"path": "src/auth.ts", "start": 0, "tokens": 10000}',
        "Rules: never invent file contents \u2014 read first, then answer from what you read, naming the "
        "files you used. If a file is not text, say you cannot read its contents.",
    ]
)

DEFAULT_SETTINGS: dict = {
    "kvCacheType": "f16",
    "systemBrief": DEFAULT_BRIEF,
    "toolToggles": {"list_files": True, "read_file": True, "search": True},
    "maxToolRounds": 6,
    "engineExe": r"C:\Users\One\Desktop\LLAMA.CPPUPGRADE_ALL\implementation\vendor\llama-b12810\llama-server.exe",
    "engineModel": r"C:\Users\One\Desktop\LLAMA.CPPUPGRADE_ALL\models\qwen2.5-0.5b-instruct-q4_k_m.gguf",
    "engineArgs": "",
    "enginePort": 8080,
    "engineRuntime": "windows",
    "engineWslBin": "/home/one/src/loop9b-work/master/build/bin/llama-server",
    "engineBaseUrl": "http://127.0.0.1:8081",
    "engineThreads": 4,
    "engineGpuLayers": 0,
    # Setup 2026-11-21 (Carlos): input slices are 10k tokens; output is uncapped
    # ("whatever it is") — 32,768 ctx = a full 10k slice + brief/history + ~20k of answer room.
    "engineCtx": 32768,
    "mcp3Enabled": True,
    "mcp3ProxyUrl": "http://127.0.0.1:8090",
    "mcp3TokenFile": "",
    "mcp3Tools": ["list_dir", "read_file", "read_file_range", "search_files", "file_info"],
    # Start commands for the two local MCP cards. Empty = nothing installed on
    # this host; the UI shows that honestly and lets the user edit the path.
    "mcpProxyCmd": "",
    "mcpBridgeCmd": "",
}

_settings_cache: dict | None = None
_settings_lock = threading.Lock()


def _clamp_int(value, low, high, default):
    try:
        n = int(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, n))


def sanitize_settings(raw: dict, base: dict | None = None) -> dict:
    base = base or DEFAULT_SETTINGS
    out = dict(base)
    out["toolToggles"] = dict(base.get("toolToggles") or {})

    if raw.get("kvCacheType") in KV_TYPES:
        out["kvCacheType"] = raw["kvCacheType"]
    if isinstance(raw.get("systemBrief"), str):
        out["systemBrief"] = raw["systemBrief"][:20000]
    toggles = raw.get("toolToggles")
    if isinstance(toggles, dict):
        for key in ("list_files", "read_file", "search"):
            if isinstance(toggles.get(key), bool):
                out["toolToggles"][key] = toggles[key]
    if isinstance(raw.get("maxToolRounds"), (int, float)) and not isinstance(raw.get("maxToolRounds"), bool):
        out["maxToolRounds"] = _clamp_int(raw["maxToolRounds"], 0, 12, base["maxToolRounds"])
    if isinstance(raw.get("engineExe"), str) and raw["engineExe"]:
        out["engineExe"] = raw["engineExe"][:500]
    if isinstance(raw.get("engineModel"), str) and raw["engineModel"]:
        out["engineModel"] = raw["engineModel"][:1000]
    if isinstance(raw.get("engineArgs"), str):
        out["engineArgs"] = raw["engineArgs"][:1000]
    if raw.get("engineRuntime") in RUNTIMES:
        out["engineRuntime"] = raw["engineRuntime"]
    if isinstance(raw.get("engineWslBin"), str) and raw["engineWslBin"]:
        out["engineWslBin"] = raw["engineWslBin"][:500]
    if isinstance(raw.get("engineBaseUrl"), str) and raw["engineBaseUrl"]:
        out["engineBaseUrl"] = raw["engineBaseUrl"][:500].rstrip("/")
    if isinstance(raw.get("engineThreads"), (int, float)) and not isinstance(raw.get("engineThreads"), bool):
        out["engineThreads"] = _clamp_int(raw["engineThreads"], 1, 64, base["engineThreads"])
    if isinstance(raw.get("engineGpuLayers"), (int, float)) and not isinstance(raw.get("engineGpuLayers"), bool):
        out["engineGpuLayers"] = _clamp_int(raw["engineGpuLayers"], 0, 999, base["engineGpuLayers"])
    if isinstance(raw.get("enginePort"), (int, float)) and not isinstance(raw.get("enginePort"), bool):
        out["enginePort"] = _clamp_int(raw["enginePort"], 1, 65535, base["enginePort"])
    # Floor 16,384: a 10k-token input slice must always fit with room to answer.
    if isinstance(raw.get("engineCtx"), (int, float)) and not isinstance(raw.get("engineCtx"), bool):
        out["engineCtx"] = _clamp_int(raw["engineCtx"], 16384, 4194304, base["engineCtx"])
    if isinstance(raw.get("mcp3Enabled"), bool):
        out["mcp3Enabled"] = raw["mcp3Enabled"]
    if isinstance(raw.get("mcp3ProxyUrl"), str) and raw["mcp3ProxyUrl"]:
        out["mcp3ProxyUrl"] = raw["mcp3ProxyUrl"][:500].rstrip("/")
    if isinstance(raw.get("mcp3TokenFile"), str):
        out["mcp3TokenFile"] = raw["mcp3TokenFile"][:1000]
    tools = raw.get("mcp3Tools")
    if isinstance(tools, list):
        out["mcp3Tools"] = [t for t in tools if isinstance(t, str) and t][:50]
    for key in ("mcpProxyCmd", "mcpBridgeCmd"):
        if isinstance(raw.get(key), str):
            out[key] = raw[key][:1000]
    return out


def load_settings() -> dict:
    global _settings_cache
    with _settings_lock:
        if _settings_cache is not None:
            return _settings_cache
        saved: dict = {}
        try:
            if SETTINGS_FILE.exists():
                saved = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
                if not isinstance(saved, dict):
                    saved = {}
        except (OSError, ValueError):
            saved = {}
        _settings_cache = sanitize_settings({**DEFAULT_SETTINGS, **saved})
        return _settings_cache


def save_settings(next_: dict, base: dict) -> dict:
    global _settings_cache
    with _settings_lock:
        cleaned = sanitize_settings(next_, base)
        tmp = SETTINGS_FILE.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(cleaned, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp.replace(SETTINGS_FILE)
        _settings_cache = cleaned
        return cleaned


# --------------------------------------------------------------------------
# helpers
# --------------------------------------------------------------------------

_ARG_RE = re.compile(r'"([^"]*)"|\'([^\']*)\'|(\S+)')


def split_args(text: str) -> list[str]:
    """Shell-ish argument splitting, matching the original server.mjs regex."""
    out: list[str] = []
    for m in _ARG_RE.finditer(text or ""):
        out.append(m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else m.group(3)))
    return out


def exec_file(file: str, args: list[str], timeout: int = 15) -> tuple[bool, str]:
    """Run a program, hiding its window. Returns (had_error, stdout)."""
    try:
        proc = subprocess.run(
            [file, *args],
            capture_output=True,
            text=True,
            timeout=timeout,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return False, (proc.stdout or "")
    except (OSError, subprocess.SubprocessError) as exc:
        return True, str(exc)


def port_has_listener(host: str, port, timeout: float = 0.7) -> bool:
    """True when a TCP listener accepts connections on host:port."""
    try:
        port = int(port)
    except (TypeError, ValueError):
        return False
    if port <= 0:
        return False
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def engine_base_for(s: dict) -> str:
    if s["engineRuntime"] == "ollama":
        return "http://127.0.0.1:11434"
    if s["engineRuntime"] == "external" and s["engineBaseUrl"]:
        return s["engineBaseUrl"]
    return f"http://127.0.0.1:{s['enginePort']}"


def engine_models_ok(base: str, timeout: float = 3.0) -> bool:
    try:
        with urllib.request.urlopen(base + "/v1/models", timeout=timeout) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def url_port(base: str, default: int) -> int:
    try:
        return int(urllib.parse.urlsplit(base).port or default)
    except (TypeError, ValueError):
        return default


# --------------------------------------------------------------------------
# engine proxies
# --------------------------------------------------------------------------


def api_models():
    s = load_settings()
    base = engine_base_for(s)
    try:
        with urllib.request.urlopen(base + "/v1/models", timeout=4) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        models = [
            {"id": m.get("id"), "engine": s.get("engineRuntime") or "llama.cpp", "up": True}
            for m in (data.get("data") or [])
        ]
        return jsonify({"up": True, "base": base, "runtime": s["engineRuntime"], "models": models})
    except Exception:
        return jsonify({"up": False, "base": base, "runtime": s["engineRuntime"], "models": []})


def _stream_upstream(up, content_type: str, status: int):
    """Relay an already-open upstream response chunk by chunk (SSE-safe)."""

    def generate():
        try:
            while True:
                reader = getattr(up, "read1", None)
                chunk = reader(8192) if reader else up.read(8192)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                up.close()
            except Exception:
                pass

    return Response(
        stream_with_context(generate()),
        status=status,
        content_type=content_type,
        headers={"Cache-Control": "no-cache", "Connection": "keep-alive"},
    )


def api_chat():
    body = request.get_data()
    s = load_settings()
    base = engine_base_for(s)
    req = urllib.request.Request(
        base + "/v1/chat/completions",
        data=body,
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        up = urllib.request.urlopen(req, timeout=600)
    except urllib.error.HTTPError as exc:
        # The engine answered with an error — relay its status and body.
        payload = exc.read()
        return Response(payload, status=exc.code, content_type=exc.headers.get("Content-Type", "application/json"))
    except Exception as exc:  # connection refused / DNS / timeout
        message = (
            f"Engine unreachable at {base} ({s.get('engineRuntime') or 'llama.cpp'}): "
            f"{getattr(exc, 'message', None) or exc}"
        )
        return jsonify({"error": message}), 502
    content_type = up.headers.get("Content-Type") or "text/event-stream"
    return _stream_upstream(up, content_type, getattr(up, "status", 200))


def api_engine_props():
    s = load_settings()
    base = engine_base_for(s)
    try:
        with urllib.request.urlopen(base + "/props", timeout=4) as resp:
            if not (200 <= resp.status < 300):
                raise RuntimeError(f"props {resp.status}")
            props = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        return jsonify({"up": True, "base": base, "props": props})
    except Exception:
        return jsonify({"up": False, "base": base, "props": None})


def api_engine_models():
    """Router-mode model list. In single-model mode llama-server does not serve
    /models — surface that honestly instead of inventing a list."""
    s = load_settings()
    base = engine_base_for(s)
    try:
        with urllib.request.urlopen(base + "/models", timeout=4) as resp:
            if not (200 <= resp.status < 300):
                return jsonify({"router": False, "status": resp.status, "models": []})
            data = json.loads(resp.read().decode("utf-8", "replace") or "{}")
        models = []
        for m in (data.get("data") or []):
            status = m.get("status")
            if isinstance(status, dict):
                status = status.get("value")
            models.append({"id": m.get("id"), "status": status or "unknown"})
        return jsonify({"router": True, "models": models})
    except Exception:
        return jsonify({"router": False, "status": 0, "models": []})


def api_engine_model_action(action: str):
    body = request.get_data() or b"{}"
    s = load_settings()
    req = urllib.request.Request(
        engine_base_for(s) + "/models/" + action,
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            text = resp.read().decode("utf-8", "replace")
            ok, status = 200 <= resp.status < 300, resp.status
    except urllib.error.HTTPError as exc:
        text = exc.read().decode("utf-8", "replace")
        ok, status = False, exc.code
    except Exception as exc:
        return jsonify({"ok": False, "status": 0, "result": str(exc)})
    try:
        parsed = json.loads(text)
    except ValueError:
        parsed = text
    return jsonify({"ok": ok, "status": status, "result": parsed})


# --------------------------------------------------------------------------
# engine restart (explicit, user-triggered only)
# --------------------------------------------------------------------------


def to_wsl_path(value: str) -> str:
    p = (value or "").replace("\\", "/")
    if len(p) > 2 and p[1] == ":" and p[0].isalpha():
        return "/mnt/" + p[0].lower() + "/" + p[3:]
    return p


def kill_wsl_engine(port) -> None:
    if sys.platform != "win32":
        return
    cmd = f"fuser -k {int(port)}/tcp 2>/dev/null || pkill -f 'build/bin/llama-server' || true"
    exec_file("wsl.exe", ["-e", "bash", "-lc", cmd], timeout=20)


def kill_port_listener(port) -> list[int]:
    killed: list[int] = []
    if sys.platform == "win32":
        _, stdout = exec_file("netstat", ["-ano", "-p", "TCP"], timeout=20)
        pids: set[int] = set()
        for line in stdout.splitlines():
            parts = line.split()
            if (
                len(parts) >= 5
                and parts[0] == "TCP"
                and parts[1].endswith(":" + str(port))
                and "LISTENING" in parts[3].upper()
            ):
                pid = parts[-1]
                if pid.isdigit():
                    pids.add(int(pid))
        for pid in pids:
            err, _ = exec_file("taskkill", ["/PID", str(pid), "/F"], timeout=15)
            if not err:
                killed.append(pid)
    else:
        # POSIX best effort (the production target is Windows; this keeps the
        # endpoint functional, not silent, elsewhere).
        exec_file("sh", ["-c", f"command -v fuser >/dev/null 2>&1 && fuser -k {port}/tcp 2>/dev/null; true"])
    return killed


def api_engine_restart():
    s = load_settings()
    base = engine_base_for(s)
    use_wsl = s["engineRuntime"] == "wsl"
    try:
        kill_wsl_engine(s["enginePort"])
        killed = kill_port_listener(s["enginePort"])

        if s["engineRuntime"] == "ollama":
            ok = engine_models_ok("http://127.0.0.1:11434")
            if ok:
                return jsonify(
                    {"ok": True, "runtime": "ollama", "base": "http://127.0.0.1:11434", "args": [], "killed": killed}
                )
            return jsonify(
                {
                    "ok": False,
                    "runtime": "ollama",
                    "base": "http://127.0.0.1:11434",
                    "error": "Ollama is not answering on 127.0.0.1:11434. Start Ollama, then apply again.",
                }
            )

        if s["engineRuntime"] == "external":
            ok = engine_models_ok(base)
            if ok:
                return jsonify({"ok": True, "runtime": "external", "base": base, "args": [], "killed": killed})
            port = url_port(base, s["enginePort"])
            return jsonify(
                {
                    "ok": False,
                    "runtime": "external",
                    "base": base,
                    "error": (
                        f"No OpenAI-compatible server at {base}. Start Colibri with: "
                        f"coli serve --model <model-dir> --port {port}."
                    ),
                }
            )

        model = to_wsl_path(s["engineModel"]) if use_wsl else s["engineModel"]
        args = ["-m", model, "--host", "127.0.0.1", "--port", str(s["enginePort"]), "-c", str(s["engineCtx"])]
        if isinstance(s.get("engineThreads"), int):
            args += ["-t", str(s["engineThreads"])]
        if isinstance(s.get("engineGpuLayers"), int):
            args += ["-ngl", str(s["engineGpuLayers"])]
        if s["kvCacheType"] != "f16":
            args += ["-ctk", s["kvCacheType"], "-ctv", s["kvCacheType"]]
        if s["engineArgs"].strip():
            args += split_args(s["engineArgs"])

        # Wait until the old engine stops answering (max ~15 s).
        for _ in range(15):
            if not engine_models_ok(base):
                break
            time.sleep(1)
        if engine_models_ok(base):
            return jsonify(
                {
                    "ok": False,
                    "kvCacheType": s["kvCacheType"],
                    "error": (
                        f"The old engine on port {s['enginePort']} is still answering after a stop attempt "
                        "— restart aborted, nothing was launched."
                    ),
                    "killed": killed,
                }
            )

        launch_exe = "wsl.exe" if use_wsl else s["engineExe"]
        launch_args = ["-e", s["engineWslBin"], *args] if use_wsl else args
        try:
            child = subprocess.Popen(
                [launch_exe, *launch_args],
                cwd=str(ROOT),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=(subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS)
                if sys.platform == "win32"
                else 0,
            )
        except OSError as exc:
            return jsonify(
                {
                    "ok": False,
                    "kvCacheType": s["kvCacheType"],
                    "error": f"Could not launch the engine ({launch_exe}): {exc}",
                    "killed": killed,
                }
            )
        pid = child.pid

        # Poll until the new engine answers (model load can take a long time).
        for _ in range(180):
            time.sleep(2)
            if engine_models_ok(base):
                return jsonify(
                    {
                        "ok": True,
                        "kvCacheType": s["kvCacheType"],
                        "runtime": s["engineRuntime"],
                        "pid": pid,
                        "args": args,
                        "killed": killed,
                    }
                )
        return jsonify(
            {
                "ok": False,
                "kvCacheType": s["kvCacheType"],
                "runtime": s["engineRuntime"],
                "pid": pid,
                "args": args,
                "killed": killed,
                "error": (
                    "The engine was launched but did not answer within ~120 s. It may still be loading, "
                    "or it may have failed to start — check the engine on the PC."
                ),
            }
        )
    except Exception as exc:
        return jsonify({"ok": False, "kvCacheType": s["kvCacheType"], "error": str(exc)})


# --------------------------------------------------------------------------
# MCP3 client: shell server -> mcpn-proxy
# --------------------------------------------------------------------------
# Protocol adapter: JSON-RPC 2.0 over HTTP JSON or SSE, with a conservative set
# of endpoint shapes used by mcpn-proxy builds. All settings (URL, token,
# enabled tool names) stay on the server; nothing is sent to the browser.


def proxy_token(s: dict) -> str:
    raw = (s.get("mcp3TokenFile") or "").strip()
    if not raw:
        return ""
    path = Path(raw)
    if not path.is_absolute():
        path = SETTINGS_FILE.parent / path
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _parse_body(text: str):
    """Parse a JSON-RPC response that may be plain JSON or SSE `data:` lines."""
    trimmed = (text or "").strip()
    if not trimmed:
        return None
    if trimmed[:1] in "{[":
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


def _unwrap(payload):
    if isinstance(payload, list):
        obj = next((x for x in payload if isinstance(x, dict) and x.get("result")), None)
    else:
        obj = payload
    if not isinstance(obj, dict):
        return None
    if obj.get("error"):
        err = obj["error"]
        if isinstance(err, dict):
            code, message = err.get("code", ""), err.get("message", "unknown")
        else:
            code, message = "", str(err)
        raise RuntimeError(f"proxy JSON-RPC error {code}: {message}")
    return obj.get("result", obj)


def _post(url: str, payload: dict, headers: dict, timeout: float):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(url, data=data, headers=headers, method="POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            if not (200 <= resp.status < 300):
                raise RuntimeError(f"HTTP {resp.status}")
            return _parse_body(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        raise RuntimeError(f"HTTP {exc.code}") from exc


def _rpc(s: dict, method: str, params: dict, timeout: float = 8.0):
    base = (s.get("mcp3ProxyUrl") or "").rstrip("/")
    if not base:
        raise RuntimeError("MCP3 proxy URL is empty in settings.")
    token = proxy_token(s)
    headers = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    if token:
        headers["Authorization"] = "Bearer " + token
        headers["x-mcp-token"] = token
    envelope = {"jsonrpc": "2.0", "id": int.from_bytes(os.urandom(4), "big") % 1_000_000 + 1, "method": method, "params": params}
    plain = {"method": method, "params": params}
    urls = [f"{base}/mcp", f"{base}/messages", base, f"{base}/{method}"]
    failures: list[str] = []
    for url in urls:
        for payload in (envelope, plain):
            try:
                data = _post(url, payload, headers, timeout)
                result = _unwrap(data)
                if result is not None:
                    return result
                failures.append(f"{urllib.parse.urlsplit(url).path or '/'} returned no JSON-RPC result")
            except Exception as exc:
                failures.append(f"{urllib.parse.urlsplit(url).path or '/'}: {exc}")
    raise RuntimeError(f"mcpn-proxy did not answer {method} ({'; '.join(failures[:2])})")


def mcp_list_tools(s: dict, timeout: float = 8.0) -> list[dict]:
    result = _rpc(s, "tools/list", {}, timeout)
    if not isinstance(result, dict) or not isinstance(result.get("tools"), list):
        raise RuntimeError("mcpn-proxy tools/list returned no tool list.")
    tools = []
    for tool in result["tools"]:
        name = str((tool or {}).get("name") or "")
        if name:
            tools.append({"name": name, "description": str((tool or {}).get("description") or "")})
    return tools


def mcp_health_check(s: dict, timeout: float = 3.0) -> dict:
    """Health check for the MCP3 proxy. Checks the TCP listener FIRST so a
    connection-refused is reported as "no listener" instead of a long chain of
    8 failed URL/payload guesses."""
    base = (s.get("mcp3ProxyUrl") or "").rstrip("/")
    parts = urllib.parse.urlsplit(base) if base else None
    if not parts or not parts.hostname:
        return {
            "up": False,
            "listener": False,
            "port": None,
            "tools": [],
            "detail": "MCP3 proxy URL is empty or invalid in settings.",
        }
    host = parts.hostname or "127.0.0.1"
    port = int(parts.port or (443 if parts.scheme == "https" else 80))
    if not port_has_listener(host, port):
        return {
            "up": False,
            "listener": False,
            "port": port,
            "tools": [],
            "detail": f"no listener on {host}:{port} — mcpn-proxy is not running on this host",
        }
    try:
        tools = mcp_list_tools(s, timeout)
        return {
            "up": True,
            "listener": True,
            "port": port,
            "tools": tools,
            "detail": f"mcpn-proxy at {host}:{port} answered tools/list ({len(tools)} upstream tools).",
        }
    except Exception as exc:
        return {
            "up": False,
            "listener": True,
            "port": port,
            "tools": [],
            "detail": f"listener on {host}:{port}, but tools/list failed: {str(exc)[:220]}",
        }


def mcp_call_tool(s: dict, name: str, args: dict) -> dict:
    result = _rpc(s, "tools/call", {"name": name, "arguments": args or {}}, 20.0)
    content = result.get("content") if isinstance(result, dict) else None
    texts = []
    for item in content if isinstance(content, list) else []:
        if isinstance(item, dict) and isinstance(item.get("text"), str):
            texts.append(item["text"])
        elif isinstance(item, str):
            texts.append(item)
    text = "\n".join(t for t in texts if t)
    if not text:
        if isinstance(result, dict) and isinstance(result.get("text"), str):
            text = result["text"]
        else:
            text = json.dumps(result, indent=2, ensure_ascii=False) if result is not None else "null"
    receipt = None
    if isinstance(result, dict):
        receipt = result.get("receipt") or (result.get("_meta") if isinstance(result.get("_meta"), dict) else None)
    return {"text": text, "isError": isinstance(result, dict) and result.get("isError") is True, "receipt": receipt}


def count_tools(payload) -> int | None:
    if not isinstance(payload, dict):
        return None
    if isinstance(payload.get("tools"), list):
        return len(payload["tools"])
    result = payload.get("result")
    if isinstance(result, dict) and isinstance(result.get("tools"), list):
        return len(result["tools"])
    if isinstance(payload.get("data"), list):
        return len(payload["data"])
    return None


# --------------------------------------------------------------------------
# bridge health
# --------------------------------------------------------------------------


def api_bridge_health():
    # 1) plain health endpoint
    try:
        with urllib.request.urlopen(BRIDGE_BASE + "/health", timeout=2.5) as resp:
            text = resp.read().decode("utf-8", "replace")
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if parsed is not None:
            return jsonify({"up": True, "tools": count_tools(parsed), "detail": parsed})
        return jsonify({"up": True, "tools": None, "note": "Bridge answered /health (non-JSON response)."})
    except Exception:
        pass  # fall through to an MCP probe

    # 2) MCP tools/list probe — proves the MCP surface itself answers
    try:
        req = urllib.request.Request(
            BRIDGE_BASE + "/",
            data=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=2.5) as resp:
            parsed = json.loads(resp.read().decode("utf-8", "replace") or "null")
        tools = count_tools(parsed)
        note = None
        if tools is None:
            note = "Bridge responded, but the tool list was not returned (it may require auth)."
        payload = {"up": True, "tools": tools}
        if note:
            payload["note"] = note
        return jsonify(payload)
    except Exception:
        return jsonify({"up": False, "tools": None})


# --------------------------------------------------------------------------
# MCP status / process control (local only)
# --------------------------------------------------------------------------

# PIDs of children started by this server, keyed by target. Listener-based
# fallback covers processes the user started outside the app.
_mcp_children: dict[str, int] = {}
_mcp_children_lock = threading.Lock()


def mcp_target_config(s: dict, target: str) -> dict:
    if target == "bridge":
        return {"port": url_port(BRIDGE_BASE, 8765), "command": s["mcpBridgeCmd"], "label": "AlterEgo bridge"}
    return {"port": url_port(s["mcp3ProxyUrl"], 8090), "command": s["mcpProxyCmd"], "label": "mcpn-proxy"}


def api_mcp_status():
    s = load_settings()
    if not s["mcp3Enabled"]:
        return jsonify(
            {
                "enabled": False,
                "proxyUp": False,
                "listener": False,
                "tools": None,
                "toolNames": [],
                "detail": "MCP3 is disabled in settings.",
                "proxyUrl": s["mcp3ProxyUrl"],
            }
        )
    health = mcp_health_check(s, 4.0)
    enabled = set(s["mcp3Tools"])
    tool_names = [t["name"] for t in health["tools"] if t["name"] in enabled]
    return jsonify(
        {
            "enabled": True,
            "proxyUp": health["up"],
            "listener": health["listener"],
            "port": health["port"],
            "tools": len(tool_names) if health["up"] else None,
            "toolNames": tool_names if health["up"] else [],
            "detail": health["detail"],
            "proxyUrl": s["mcp3ProxyUrl"],
            "commandConfigured": bool(s["mcpProxyCmd"]),
        }
    )


def api_mcp_tools():
    s = load_settings()
    if not s["mcp3Enabled"]:
        return jsonify({"tools": [], "error": "MCP3 is disabled in settings."})
    health = mcp_health_check(s, 6.0)
    if not health["up"]:
        return jsonify({"tools": [], "error": health["detail"]})
    enabled = set(s["mcp3Tools"])
    return jsonify(
        {
            "tools": [
                {"name": t["name"], "description": t["description"]}
                for t in health["tools"]
                if t["name"] in enabled
            ]
        }
    )


def resolve_command(command: str):
    parts = split_args(command)
    if not parts:
        return None
    first = parts[0]
    if "/" in first or "\\" in first:
        for candidate in (first, first + ".exe", first + ".cmd", first + ".bat"):
            if Path(candidate).exists():
                return candidate
        return None
    finder = "where" if sys.platform == "win32" else "which"
    _, stdout = exec_file(finder, [first], timeout=10)
    for line in stdout.splitlines():
        line = line.strip()
        if line:
            return line
    return None


def _target_guard(target: str, cfg: dict):
    if cfg["port"] == PORT:
        return jsonify(
            {
                "ok": False,
                "error": f"Refusing to touch the shell server's own port {PORT}.",
                "target": target,
                "port": cfg["port"],
            }
        )
    return None


def api_mcp_stop(target: str):
    s = load_settings()
    cfg = mcp_target_config(s, target)
    guard = _target_guard(target, cfg)
    if guard:
        return guard
    killed = kill_port_listener(cfg["port"])
    with _mcp_children_lock:
        child_pid = _mcp_children.pop(target, None)
    if child_pid and child_pid not in killed:
        err, _ = exec_file("taskkill", ["/PID", str(child_pid), "/F", "/T"], timeout=15)
        if not err:
            killed.append(child_pid)
    time.sleep(0.3)
    listener = port_has_listener("127.0.0.1", cfg["port"], 0.5)
    detail = (
        f"{cfg['label']}: port {cfg['port']} still has a listener."
        if listener
        else f"{cfg['label']}: no listener on {cfg['port']}."
    )
    return jsonify({"ok": not listener, "target": target, "port": cfg["port"], "listener": listener, "killed": killed, "detail": detail})


def api_mcp_start(target: str):
    s = load_settings()
    cfg = mcp_target_config(s, target)
    guard = _target_guard(target, cfg)
    if guard:
        return guard
    if not cfg["command"]:
        key = "mcpBridgeCmd" if target == "bridge" else "mcpProxyCmd"
        return jsonify(
            {
                "ok": False,
                "target": target,
                "port": cfg["port"],
                "error": (
                    f"No start command configured for {cfg['label']}. Set {key} in Settings "
                    "(full path to the local executable or script). Nothing was launched."
                ),
            }
        )
    exe = resolve_command(cfg["command"])
    if not exe:
        return jsonify(
            {
                "ok": False,
                "target": target,
                "port": cfg["port"],
                "error": f"{cfg['label']} start command was not found on this host: {cfg['command']}. "
                "Edit the command path in Settings.",
            }
        )

    # "Restart" is the same call: clear the old listener before launching.
    killed = kill_port_listener(cfg["port"])
    with _mcp_children_lock:
        _mcp_children.pop(target, None)

    args = split_args(cfg["command"])[1:]
    spawn_exe, spawn_args = exe, args
    # Windows cannot spawn .bat/.cmd directly (EINVAL); run them through cmd.exe.
    if sys.platform == "win32" and re.search(r"\.(bat|cmd)$", exe, re.I):
        spawn_exe = os.environ.get("ComSpec") or r"C:\Windows\System32\cmd.exe"
        spawn_args = ["/d", "/s", "/c", f'"{exe}"', *args]

    try:
        child = subprocess.Popen(
            [spawn_exe, *spawn_args],
            cwd=str(ROOT),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=(subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS)
            if sys.platform == "win32"
            else 0,
        )
    except OSError as exc:
        return jsonify({"ok": False, "target": target, "port": cfg["port"], "killed": killed, "error": f"Could not launch {exe}: {exc}"})

    pid = child.pid
    with _mcp_children_lock:
        _mcp_children[target] = pid

    listener = False
    for _ in range(20):
        time.sleep(0.3)
        if port_has_listener("127.0.0.1", cfg["port"], 0.4):
            listener = True
            break
    detail = (
        f"{cfg['label']} started (pid {pid}) and is listening on {cfg['port']}."
        if listener
        else f"Launched {cfg['label']} (pid {pid}), but no listener appeared on {cfg['port']} within ~6 s. Check its logs."
    )
    return jsonify(
        {"ok": listener, "target": target, "port": cfg["port"], "pid": pid, "killed": killed, "listener": listener, "exe": exe, "detail": detail}
    )


def api_mcp_control(action: str):
    try:
        body = request.get_json(silent=True) or {}
    except Exception:
        body = {}
    target = "bridge" if body.get("target") == "bridge" else "proxy"
    return api_mcp_stop(target) if action == "stop" else api_mcp_start(target)


TOOL_RESULT_CAP = 40000


def api_mcp_call():
    try:
        body = request.get_json(silent=True)
    except Exception:
        body = None
    if not isinstance(body, dict):
        return jsonify({"ok": False, "result": "invalid JSON body", "truncated": False, "isError": True, "receipt": None}), 400
    s = load_settings()
    name = body.get("name") if isinstance(body.get("name"), str) else ""
    if not s["mcp3Enabled"]:
        return jsonify({"ok": False, "result": "MCP3 is disabled in settings.", "truncated": False, "isError": True, "receipt": None})
    # Fail-closed: only the enabled tool set may be called through the proxy.
    if name not in s["mcp3Tools"]:
        return jsonify(
            {
                "ok": False,
                "result": f'Tool "{name}" is not in the enabled MCP3 tool set.',
                "truncated": False,
                "isError": True,
                "receipt": None,
            }
        ), 403
    args = body.get("args") if isinstance(body.get("args"), dict) else {}
    try:
        outcome = mcp_call_tool(s, name, args)
    except Exception as exc:
        return jsonify({"ok": False, "result": str(exc), "truncated": False, "isError": True, "receipt": None})
    text = outcome["text"]
    truncated = False
    if len(text) > TOOL_RESULT_CAP:
        text = (
            text[:TOOL_RESULT_CAP]
            + f"\n\n[Truncated: the tool result was {len(text)} characters; the app caps tool results at "
            f"{TOOL_RESULT_CAP:,} characters (~10,000 tokens). Ask for a smaller slice — e.g. "
            "read_file_range or a narrower search.]"
        )
        truncated = True
    return jsonify({"ok": not outcome["isError"], "result": text, "truncated": truncated, "isError": outcome["isError"], "receipt": outcome["receipt"]})


# --------------------------------------------------------------------------
# proxy: Flask panel internal API
# --------------------------------------------------------------------------


@app.route("/api/panel", defaults={"path": ""}, methods=["GET", "POST", "DELETE"])
@app.route("/api/panel/<path:path>", methods=["GET", "POST", "DELETE"])
def proxy_panel(path: str):
    """GET / POST / DELETE pass through with their status, content-type and
    body. text/event-stream is relayed chunk by chunk so job logs stream live."""
    method = request.method
    query = ("?" + request.query_string.decode("utf-8", "replace")) if request.query_string else ""
    target = PANEL_BASE + ("/" + path if path else "/") + query
    headers = {"Accept": request.headers.get("Accept") or "application/json"}
    if request.headers.get("Content-Type"):
        headers["Content-Type"] = request.headers["Content-Type"]
    body = request.get_data() if method != "GET" else None
    req = urllib.request.Request(target, data=body, headers=headers, method=method)
    try:
        upstream = urllib.request.urlopen(req, timeout=120)
    except urllib.error.HTTPError as exc:
        upstream = exc
    except Exception as exc:
        return jsonify(
            {
                "error": f"Panel service is not reachable at {PANEL_BASE} ({exc}). "
                "It is an internal API service; the app keeps working."
            }
        ), 502
    content_type = upstream.headers.get("Content-Type") or "application/octet-stream"
    if upstream.status == 204 or "text/event-stream" not in content_type:
        payload = upstream.read()
        return Response(payload, status=upstream.status, content_type=content_type, headers={"Cache-Control": "no-cache, no-store"})
    return _stream_upstream(upstream, content_type, upstream.status)


# --------------------------------------------------------------------------
# static UI (SPA)
# --------------------------------------------------------------------------


@app.route("/", defaults={"path": ""})
@app.route("/<path:path>")
def static_file(path: str):
    """Serve the built UI, falling back to index.html for client-side routes.

    The request path is resolved and must land inside dist/ — a traversal
    attempt never escapes it.
    """
    if not DIST.is_dir():
        return "not found — run `npm run build` first", 404
    root = DIST.resolve()
    candidate = (DIST / path.lstrip("/")).resolve() if path else root / "index.html"
    try:
        candidate.relative_to(root)
    except ValueError:
        return "forbidden", 403
    if candidate.is_file():
        mime = MIME.get(candidate.suffix.lower())
        if mime is None:
            mime = mimetypes.guess_type(str(candidate))[0] or "application/octet-stream"
        return Response(candidate.read_bytes(), content_type=mime)
    # SPA fallback
    index = root / "index.html"
    if index.is_file():
        return Response(index.read_bytes(), content_type=MIME[".html"])
    return "not found — run `npm run build` first", 404


# --------------------------------------------------------------------------
# settings + engine model routes
# --------------------------------------------------------------------------


@app.route("/api/settings", methods=["GET"])
def api_settings_get():
    return jsonify(load_settings())


@app.route("/api/settings", methods=["POST"])
def api_settings_post():
    patch = request.get_json(silent=True)
    if not isinstance(patch, dict):
        return jsonify({"error": "invalid JSON body"}), 400
    current = load_settings()
    merged = dict(current)
    merged.update(patch)
    toggles = dict(current.get("toolToggles") or {})
    if isinstance(patch.get("toolToggles"), dict):
        toggles.update(patch["toolToggles"])
    merged["toolToggles"] = toggles
    return jsonify(save_settings(merged, current))


@app.route("/api/models", methods=["GET"])
def api_models_route():
    return api_models()


@app.route("/api/chat", methods=["POST"])
def api_chat_route():
    return api_chat()


@app.route("/api/engine/props", methods=["GET"])
def api_engine_props_route():
    return api_engine_props()


@app.route("/api/engine/models", methods=["GET"])
def api_engine_models_route():
    return api_engine_models()


@app.route("/api/engine/models/load", methods=["POST"])
def api_engine_models_load():
    return api_engine_model_action("load")


@app.route("/api/engine/models/unload", methods=["POST"])
def api_engine_models_unload():
    return api_engine_model_action("unload")


@app.route("/api/engine/restart", methods=["POST"])
def api_engine_restart_route():
    return api_engine_restart()


@app.route("/api/bridge/health", methods=["GET"])
def api_bridge_health_route():
    return api_bridge_health()


@app.route("/api/mcp/status", methods=["GET"])
def api_mcp_status_route():
    return api_mcp_status()


@app.route("/api/mcp/tools", methods=["GET"])
def api_mcp_tools_route():
    return api_mcp_tools()


@app.route("/api/mcp/start", methods=["POST"])
def api_mcp_start_route():
    return api_mcp_control("start")


@app.route("/api/mcp/stop", methods=["POST"])
def api_mcp_stop_route():
    return api_mcp_control("stop")


@app.route("/api/mcp/call", methods=["POST"])
def api_mcp_call_route():
    return api_mcp_call()


# --------------------------------------------------------------------------
# request guard: loopback only
# --------------------------------------------------------------------------


@app.before_request
def _loopback_only():
    host = (request.host or "").split(":")[0].strip("[]").lower()
    if host and host not in LOCAL_HOSTS:
        return jsonify({"error": "forbidden: host header is not loopback"}), 403
    origin = request.headers.get("Origin")
    if origin:
        hostname = (urllib.parse.urlsplit(origin).hostname or "").lower()
        if hostname and hostname not in LOCAL_HOSTS:
            return jsonify({"error": "forbidden: cross-origin request rejected"}), 403
    return None


@app.errorhandler(413)
def _too_large(_err):
    return jsonify({"error": f"request body exceeds {MAX_BODY // (1024 * 1024)} MB"}), 413


def main() -> None:
    print(f"Local Models app: http://127.0.0.1:{PORT}  (engine: {LLAMA_BASE})", flush=True)
    app.run(host="127.0.0.1", port=PORT, threaded=True, debug=False, use_reloader=False)


if __name__ == "__main__":
    main()
