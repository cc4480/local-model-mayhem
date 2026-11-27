from __future__ import annotations

import os
import shutil
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

REPO_DIR = Path(__file__).resolve().parent.parent
# User-facing model library. Defaults to ~/.local/models so we never mix
# downloaded weights with source checkouts or the AirLLM package.
MODEL_DIR = Path(
    os.environ.get("AIRLLM_MODELS_DIR", str(Path.home() / ".local" / "models"))
)
# Repo-local discovery directory (already populated by the earlier AirLLM work).
DEFAULT_MODEL_DIRS = [
    MODEL_DIR,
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


def ollama_pull(job, cfg: dict) -> None:
    """Run `ollama pull` and stream output into the job log."""
    model = (cfg.get("model") or "").strip()
    if not model:
        raise ValueError("ollama pull requires a model name.")
    cmd = ["ollama", "pull", model]
    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    try:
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
    local_dir = cfg.get("local_dir") or MODEL_DIR
    local_dir = Path(local_dir)
    if not repo_id:
        raise ValueError("Hugging Face requires a repo_id (for example: Zhenya/LLaMA-Factory).")

    # Resolve a sane, predictable output location for a single file.
    if filename:
        local_dir = local_dir / repo_id.replace("/", "__") / filename

    local_dir.parent.mkdir(parents=True, exist_ok=True)

    allow = [fn for fn in ({filename} if filename else {"*"}) if fn]
    job.log(f"Downloading {repo_id} -> {local_dir}")
    r = snapshot_download(
        repo_id=repo_id,
        allow_patterns=allow,
        local_dir=str(local_dir),
        local_dir_use_symlinks=False,
        resume_download=True,
    )
    job.result = {"path": str(r), "model": repo_id}
