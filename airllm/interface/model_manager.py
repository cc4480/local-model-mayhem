from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parent.parent
# Dedicated user-facing model library (never mix weights with source checkouts).
MODEL_DIR = Path(os.environ.get("AIRLLM_MODELS_DIR", r"C:\Users\One\.local\models"))
# Repo-local discovery directory (already populated by the earlier AirLLM work).
DEFAULT_MODEL_DIRS = [
    MODEL_DIR,
    Path.home() / "AppData" / "Local" / "hermes" / "models",
    Path.home() / ".surfsense" / "models",
    Path(
        r"C:\Users\One\Desktop\LLAMA.CPPUPGRADE_ALL\models"
    ).resolve(),
    Path.home() / "Desktop" / "LLAMA.CPPUPGRADE_ALL" / "models",
]
REDUCED_WALK = {
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".cache",
    "logs",
    ".idea",
    ".vscode",
    "dist",
    "build",
}
ALLOWED_EXT = {".gguf", ".ggml", ".safetensors", ".bin", ".pt", ".safetensors.index.json"}
HF_HOME = Path(
    os.environ.get("HF_HOME", str(Path.home() / ".cache" / "huggingface" / "hub"))
)
OLLAMA_BASE = "http://127.0.0.1:11434"
OLLAMA_TAG_RE = re.compile(r"^[a-zA-Z0-9._-]+(:[a-zA-Z0-9._-]+)?$")
HF_REPO_RE = re.compile(r"^[\w.-]+/[\w.-]+$")
HF_FILE_EXT = (".gguf", ".safetensors")


def iso_ts(ts: float | None) -> str:
    if ts is None:
        return ""
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _pretty(size: int) -> str:
    size = float(size)
    if size >= 1_000_000_000:
        return f"{size / 1_000_000_000:,.2f} GB"
    if size >= 1_000_000:
        return f"{size / 1_000_000:,.2f} MB"
    if size >= 1_000:
        return f"{size / 1_000:,.1f} KB"
    return f"{size:,.0f} B"


def _walk_model_files(root: Path):
    """Yield model files under root, skipping noise directories."""
    for dirpath, dirnames, filenames in os.walk(root, topdown=True):
        dirnames[:] = [d for d in dirnames if d not in REDUCED_WALK]
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix.lower() in ALLOWED_EXT:
                yield p


_GGUF_SCALAR = {0: "<B", 1: "<b", 2: "<H", 3: "<h", 4: "<I", 5: "<i",
                6: "<f", 10: "<Q", 11: "<q", 12: "<d"}
_QUANT_RE = re.compile(
    r"(?i)(IQ\d+_[A-Z0-9_]+|Q\d+_K_[SML]|Q\d+_K|Q\d+_\d+|Q\d+|BF16|F16|FP16|F32)"
)


def _gguf_string(f) -> str:
    n = struct.unpack("<Q", f.read(8))[0]
    if n > 1_000_000:
        raise ValueError("implausible GGUF string length")
    return f.read(n).decode("utf-8", "replace")


def _gguf_value(f, typ: int):
    if typ == 8:
        return _gguf_string(f)
    if typ in _GGUF_SCALAR:
        size = struct.calcsize(_GGUF_SCALAR[typ])
        raw = f.read(size)
        if len(raw) != size:
            raise ValueError("short GGUF value")
        return struct.unpack(_GGUF_SCALAR[typ], raw)[0]
    if typ == 7:
        raw = f.read(1)
        if not raw:
            raise ValueError("short GGUF bool")
        return bool(raw[0])
    if typ == 9:
        elem = struct.unpack("<I", f.read(4))[0]
        n = struct.unpack("<Q", f.read(8))[0]
        if n > 10_000_000:
            raise ValueError("implausible GGUF array")
        for _ in range(n):
            _gguf_skip(f, elem)
        return None
    raise ValueError(f"unsupported GGUF value type {typ}")


def _gguf_skip(f, typ: int) -> None:
    if typ == 8:
        _gguf_string(f)
    elif typ in _GGUF_SCALAR:
        f.read(struct.calcsize(_GGUF_SCALAR[typ]))
    elif typ == 7:
        f.read(1)
    elif typ == 9:
        elem = struct.unpack("<I", f.read(4))[0]
        n = struct.unpack("<Q", f.read(8))[0]
        for _ in range(n):
            _gguf_skip(f, elem)
    else:
        raise ValueError(f"unsupported GGUF value type {typ}")


def gguf_summary(path: Path) -> dict:
    """Read GGUF header metadata without loading weights (fast, best-effort)."""
    try:
        with path.open("rb") as f:
            if f.read(4) != b"GGUF":
                return {}
            _version, _tensors, n_kv = struct.unpack("<IQQ", f.read(20))
            meta = {}
            for _ in range(min(n_kv, 2000)):
                key = _gguf_string(f)
                typ = struct.unpack("<I", f.read(4))[0]
                value = _gguf_value(f, typ)
                if value is not None:
                    meta[key] = value
    except (OSError, ValueError, struct.error):
        return {}

    arch = str(meta.get("general.architecture") or "")
    experts = meta.get(f"{arch}.expert_count", meta.get("llama.expert_count"))
    try:
        experts = int(experts) if experts is not None else 0
    except (TypeError, ValueError):
        experts = 0
    name = path.name.lower()
    if "loop" in arch.lower() or "sensenova" in arch.lower() or "loop" in name:
        kind = "loop9b"
    elif experts > 1:
        kind = "moe"
    else:
        kind = "dense"
    m = _QUANT_RE.search(path.name)
    return {
        "arch_raw": arch or None,
        "architecture": kind,
        "experts": experts,
        "quant": m.group(1).upper() if m else None,
        "context_length": meta.get(f"{arch}.context_length"),
        "block_count": meta.get(f"{arch}.block_count"),
        "mtp_layers": meta.get(f"{arch}.nextn_predict_layers"),
        "loop_start": meta.get(f"{arch}.loop.start"),
        "loop_end": meta.get(f"{arch}.loop.end"),
        "loop_count": meta.get(f"{arch}.loop.count"),
    }


def scan_local_models():
    """Return file models found on this PC, with size/date metadata."""
    out: list[dict] = []
    seen: set[str] = set()
    roots = list(DEFAULT_MODEL_DIRS) + [HF_HOME]
    for root in roots:
        if not root.is_dir():
            continue
        for p in _walk_model_files(root):
            try:
                key = str(p.resolve())
            except OSError:
                key = str(p)
            if key in seen:
                continue
            seen.add(key)
            try:
                st = p.stat()
            except OSError:
                continue
            out.append(
                {
                    "path": str(p),
                    "name": p.name,
                    "size": _pretty(st.st_size),
                    "size_bytes": st.st_size,
                    "modified": iso_ts(st.st_mtime),
                    "free_bytes": None,
                    "metadata": gguf_summary(p) if p.suffix.lower() == ".gguf" else {},
                }
            )
    out.sort(key=lambda m: m["name"].lower())
    return out


def list_ollama() -> list[dict]:
    """Read the local Ollama registry if the service is answering."""
    try:
        import urllib.request
        import json

        with urllib.request.urlopen(
            "http://127.0.0.1:11434/v1/models", timeout=3
        ) as r:
            data = json.load(r)
        models = data.get("data") or []
        return [
            {"name": m.get("id", ""), "engine": "ollama", "up": True}
            for m in models
        ]
    except Exception:
        return []


def _ollama_daemon_up(timeout: float = 2.0) -> bool:
    """Probe the real Ollama HTTP API before attempting a pull."""
    try:
        with urllib.request.urlopen(OLLAMA_BASE + "/api/tags", timeout=timeout) as r:
            return int(getattr(r, "status", 200)) == 200
    except Exception:
        return False


def _start_ollama_daemon(job) -> bool:
    """Best-effort background spawn of `ollama serve`; poll briefly for readiness."""
    flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    flags |= getattr(subprocess, "DETACHED_PROCESS", 0)
    try:
        subprocess.Popen(
            ["ollama", "serve"], stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=flags,
        )
        job.log("Spawned 'ollama serve' in the background; waiting for the API ...")
    except Exception as exc:  # noqa: BLE001
        job.log(f"Could not spawn 'ollama serve': {exc}")
        return False
    for _ in range(12):
        time.sleep(0.5)
        if _ollama_daemon_up(timeout=1.0):
            job.log("Ollama daemon is now answering on 127.0.0.1:11434.")
            return True
    return False


def ollama_pull(job, cfg: dict) -> None:
    """Validate the tag, ensure the daemon is up, then stream `ollama pull`."""
    raw_model = (cfg.get("model") or "").strip()
    if not raw_model:
        raise ValueError("ollama pull requires a model name.")
    # Accept a pasted full command, but exactly once (no double prefix).
    model = re.sub(r"(?i)^ollama\s+pull\s+", "", raw_model).strip()
    if not OLLAMA_TAG_RE.fullmatch(model):
        raise ValueError(
            f"Invalid Ollama model name/tag: {model!r} "
            "(expected name or name:tag with letters, digits, ., _ or -)"
        )
    if not _ollama_daemon_up():
        job.log("Ollama daemon is not answering on 127.0.0.1:11434.")
        if not _start_ollama_daemon(job):
            raise RuntimeError(
                "Ollama daemon not running on 127.0.0.1:11434 — "
                "start Ollama or verify installation"
            )
    job.log(f"Pulling {model} via 127.0.0.1:11434 ...")
    proc = subprocess.Popen(
        ["ollama", "pull", model], stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT, text=True, bufsize=1,
    )
    try:
        assert proc.stdout is not None
        for line in iter(proc.stdout.readline, ""):
            if not line:
                break
            job.log(line.rstrip())
        proc.wait()
    finally:
        if proc.stdout:
            proc.stdout.close()
    if proc.returncode != 0:
        raise RuntimeError(f"ollama pull failed (rc={proc.returncode}).")
    job.log(f"Pull complete: {model}")


def hf_download(job, cfg: dict) -> None:
    """Download (or resume) one or all files from a Hugging Face repo."""
    try:
        from huggingface_hub import snapshot_download
    except Exception as exc:  # pragma: no cover
        raise RuntimeError(
            "huggingface_hub is required for Hugging Face downloads. "
            "Install it with `pip install huggingface_hub`."
        ) from exc

    repo_id = (cfg.get("repo_id") or "").strip()
    filename = (cfg.get("filename") or "").strip()
    if not HF_REPO_RE.fullmatch(repo_id) or any(
        part in (".", "..", "") for part in repo_id.split("/")
    ):
        raise ValueError(f"Invalid Hugging Face repo_id: {repo_id!r} (expected org/model).")
    if filename and not filename.lower().endswith(HF_FILE_EXT):
        raise ValueError(
            f"Invalid model filename: {filename!r} (expected .gguf or .safetensors)."
        )
    local_dir = Path(cfg.get("local_dir") or MODEL_DIR)
    if filename:
        local_dir = local_dir / repo_id.replace("/", "__") / filename
    local_dir.parent.mkdir(parents=True, exist_ok=True)

    allow = [filename] if filename else ["*.gguf", "*.safetensors"]
    kw = {
        "repo_id": repo_id, "allow_patterns": allow, "local_dir": str(local_dir),
        "resume_download": True, "local_dir_use_symlinks": False,
    }
    job.log(f"Downloading {repo_id} -> {local_dir} (resume enabled, redirects followed)")
    try:
        result = snapshot_download(**kw)
    except TypeError as exc:
        # huggingface_hub >= 2.4 removed the legacy flags; resume is the default.
        if "unexpected keyword argument" not in str(exc):
            raise
        job.log(f"Legacy download flags unsupported ({exc}); using current API.")
        kw.pop("resume_download", None)
        kw.pop("local_dir_use_symlinks", None)
        result = snapshot_download(**kw)
    job.log(f"Download complete: {result}")
    job.result = {"path": str(result), "model": repo_id}
