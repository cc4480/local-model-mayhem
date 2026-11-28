"""Lifecycle manager for the Local Models shell app (127.0.0.1:3210 only).

Kept out of server.py so the route file stays manageable. All subprocesses are
local, bound to loopback by the shell app itself, and never use shell=True.
"""
from __future__ import annotations

import os
import subprocess
import sys
import threading
import time
import urllib.request
from collections import deque
from pathlib import Path

HOST = "127.0.0.1"
PORT = 3210
# Resolved relative to this file so the manager works from any checkout, not
# just the machine the paths were first written on.
APP_DIR = Path(__file__).resolve().parents[2] / "local-models-app"
START_TIMEOUT = 15


class LocalStudioManager:
    """Start/stop `python shell_server.py`, probe readiness, stream startup logs."""

    def __init__(self, app_dir: Path = APP_DIR, port: int = PORT):
        self.app_dir = Path(app_dir)
        self.port = int(port)
        self.base = f"http://{HOST}:{self.port}"
        self._proc = None
        self._error = None
        self._logs: deque[str] = deque(maxlen=200)
        self._lock = threading.RLock()  # reentrant: start() logs while holding it

    def _log(self, text: str) -> None:
        stamp = time.strftime("%H:%M:%S")
        with self._lock:
            self._logs.append(f"{stamp} {str(text).rstrip()}")

    def probe(self, timeout: float = 1.0) -> bool:
        """True only when the upstream app answers on loopback."""
        try:
            with urllib.request.urlopen(self.base + "/", timeout=timeout) as response:
                return 200 <= int(getattr(response, "status", 200)) < 500
        except Exception:  # noqa: BLE001 - any failure means "not up"
            return False

    def status(self) -> dict:
        with self._lock:
            proc = self._proc
            logs = list(self._logs)
            error = self._error
        up = self.probe()
        if up:
            state, error = "running", None
        elif proc is not None and proc.poll() is None:
            state = "starting"
        elif error:
            state = "error"
        else:
            state = "stopped"
        return {
            "state": state,
            "running": up,
            "url": self.base,
            "pid": getattr(proc, "pid", None) if proc is not None else None,
            "error": error if state == "error" else None,
            "logs": logs[-40:],
        }

    def _pump(self, stream) -> None:
        """Relay shell stdout/stderr into status().logs in real time."""
        try:
            for raw in stream:
                self._log(raw.rstrip())
        except Exception as exc:  # noqa: BLE001
            self._log(f"[log reader] {exc}")

    def start(self, timeout: int = START_TIMEOUT) -> dict:
        """Start the app if down; poll until it answers or report why not."""
        if self.probe():
            self._log("upstream already listening; nothing to start")
            return self.status()

        with self._lock:
            if self._proc is None or self._proc.poll() is not None:
                entry = self.app_dir / "shell_server.py"
                if not entry.is_file():
                    self._error = f"shell_server.py not found in {self.app_dir}"
                    return self.status()
                self._error = None
                self._logs.clear()
                self._log(f"$ python shell_server.py  (cwd={self.app_dir})")
                env = dict(os.environ)
                env["PORT"] = str(self.port)
                env.setdefault("PANEL_BASE", "http://127.0.0.1:8770")
                try:
                    self._proc = subprocess.Popen(
                        [sys.executable, "-u", "shell_server.py"], cwd=str(self.app_dir), env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                        text=True, bufsize=1, errors="replace",
                    )
                except Exception as exc:  # noqa: BLE001
                    self._error = f"could not start the shell server: {exc}"
                    return self.status()
                stdout = self._proc.stdout
                if stdout is not None:
                    threading.Thread(target=self._pump, args=(stdout,), daemon=True).start()

        deadline = time.monotonic() + max(1, int(timeout))
        while time.monotonic() < deadline:
            if self.probe(timeout=0.5):
                self._log(f"Local Models app ready on {self.base}")
                with self._lock:
                    self._error = None
                return self.status()
            proc = self._proc
            if proc is not None and proc.poll() not in (None, 0):
                with self._lock:
                    self._error = f"shell server exited with code {proc.returncode}"
                break
            time.sleep(0.25)
        if not self.probe(timeout=0.5):
            with self._lock:
                if not self._error:
                    self._error = f"upstream did not become ready within {timeout}s"
        return self.status()

    def stop(self) -> dict:
        """Stop only the process this manager started."""
        with self._lock:
            proc = self._proc
            self._proc = None
            self._error = None
        if proc is not None and proc.poll() is None:
            self._log("stopping Local Models app ...")
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except Exception:  # noqa: BLE001
                proc.kill()
        self._log("Local Models app stopped (external servers left alone)")
        return self.status()


studio = LocalStudioManager()
