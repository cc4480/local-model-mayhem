"""Server readiness, GGUF validation and subprocess exit reporting.

Used by the AirLLM Control Panel's Serve manager. Kept separate from server.py
so the panel's huge route file does not grow another 200 lines.
"""
from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

LOADING_STATUS = "Starting / Loading weights into RAM..."
READY_STATUS = "Ready"


def validate_gguf(path: str) -> dict[str, Any]:
    """Fail fast on a missing, empty or non-GGUF model file."""
    p = Path(path)
    if not p.is_file():
        raise FileNotFoundError(f"GGUF model not found: {path}")
    size = p.stat().st_size
    if size < 16:
        raise ValueError(f"GGUF model is too small to be valid ({size} bytes): {path}")
    with p.open("rb") as fh:
        magic = fh.read(4)
    if magic != b"GGUF":
        raise ValueError(f"Not a GGUF file (magic={magic!r}): {path}")
    return {"path": str(p), "size_bytes": size}


def _health_once(base: str, timeout: float) -> str:
    """Return a short reason string; empty means healthy."""
    req = urllib.request.Request(base + "/health", method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            body = resp.read().decode("utf-8", "replace")
            if resp.status != 200:
                return f"HTTP {resp.status}: {body[:200]}"
            try:
                payload = json.loads(body)
            except ValueError:
                return f"HTTP 200 with non-JSON body: {body[:200]}"
            status = str(payload.get("status", "")).strip().lower()
            if status in ("ok", "ready", "healthy"):
                return ""
            return f"HTTP 200 status={status!r}: {body[:200]}"
    except urllib.error.HTTPError as exc:
        return f"HTTP {exc.code}: {exc.read().decode('utf-8', 'replace')[:200]}"
    except Exception as exc:  # noqa: BLE001
        return f"{type(exc).__name__}: {exc}"


def wait_for_ready(service: Any, log, timeout: int = 180) -> bool:
    """Poll /health with exponential backoff until the server reports ok."""
    base = f"http://{service.host}:{service.port}".rstrip("/")
    deadline = time.monotonic() + max(30, int(timeout))
    delay = 0.5
    attempt = 0
    last = "not polled"
    started = time.monotonic()
    log(LOADING_STATUS)

    while time.monotonic() < deadline:
        attempt += 1
        last = _health_once(base, timeout=min(5.0, max(1.0, delay * 2)))
        if not last:
            elapsed = time.monotonic() - started
            log(f"Ready after {attempt} health check(s), {elapsed:.1f}s")
            service.ready = True
            service.readiness = READY_STATUS
            service.ready_error = None
            return True
        time.sleep(delay)
        delay = min(8.0, delay * 1.8)

    service.ready = False
    service.readiness = "Not ready"
    service.ready_error = last
    raise RuntimeError(
        f"Server did not become ready within {timeout}s (last health: {last})"
    )


def watch_exit(service: Any) -> None:
    """Log the subprocess exit code so stderr/stalls are visible in Job console."""
    if service.proc is None:
        return
    rc = service.proc.wait()
    setattr(service, "exit_code", rc)
    if rc != 0:
        service.log(f"[exited rc={rc}]")
        service.ready = False
        service.readiness = "Exited"
        service.ready_error = f"exit code {rc}"


def readiness_public(service: Any) -> dict[str, Any]:
    """Fields merged into Service.public() for the UI."""
    return {
        "ready": bool(getattr(service, "ready", False)),
        "readiness": getattr(service, "readiness", LOADING_STATUS),
        "ready_error": getattr(service, "ready_error", None),
        "exit_code": getattr(service, "exit_code", None),
    }
