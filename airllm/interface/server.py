"""AirLLM Control Panel - local web interface for the AirLLM repo.

Runs only on 127.0.0.1. Start with:  python interface/server.py
"""
from __future__ import annotations

import importlib.metadata
import io
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path


from service_health import (
    LOADING_STATUS, validate_gguf, wait_for_ready, watch_exit, readiness_public,
)

from model_manager import (
    iso_ts, scan_local_models, list_ollama, ollama_pull, hf_download,
)
from local_studio import studio

REPO = Path(__file__).resolve().parent.parent
SRC = REPO / "air_llm"
COLIBRI_REPO = Path(r"C:\Users\One\colibri")
LOOP9B_REPO = Path(r"C:\Users\One\loop9b-turbo")
BASH_EXE = shutil.which("bash") or "bash"
WSL_BIN = "/home/one/src/loop9b-work/master/build/bin/llama-server"
COLIBRI_CATALOG_PATH = Path(__file__).resolve().parent / "colibri_commands.json"
for _p in (str(SRC), str(REPO)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from flask import Flask, Response, jsonify, render_template, request, stream_with_context  # noqa: E402

app = Flask(__name__)
app.json.sort_keys = False  # keep the script catalog in its declared order
app.jinja_env.auto_reload = True  # pick up template edits without a restart

MAX_LOG_LINES = 4000
MAX_JOBS = 40


# --------------------------------------------------------------------------- jobs
class Job:
    def __init__(self, kind: str, title: str):
        self.id = uuid.uuid4().hex[:10]
        self.kind = kind
        self.title = title
        self.status = "queued"
        self.logs: list[str] = []
        self.result = None
        self.error = None
        self.started = None
        self.finished = None
        self.proc = None
        self.lock = threading.Lock()

    def log(self, text):
        with self.lock:
            for line in str(text).splitlines() or [""]:
                self.logs.append(line.rstrip("\r"))
            if len(self.logs) > MAX_LOG_LINES:
                del self.logs[: len(self.logs) - MAX_LOG_LINES]

    def finish(self, result=None, error=None, status="done"):
        with self.lock:
            if error is not None and status == "done":
                status = "error"  # a failed job must never remain "running"/"done"
            self.result = result
            self.error = error
            self.status = status
            self.finished = time.time()
            self.proc = None

    def public(self):
        with self.lock:
            return {
                "id": self.id,
                "kind": self.kind,
                "title": self.title,
                "status": self.status,
                "logs": self.logs[-400:],
                "result": self.result,
                "error": self.error,
                "started": self.started,
                "finished": self.finished,
            }


JOBS: dict[str, Job] = {}
JOBS_LOCK = threading.Lock()


class LogWriter(io.TextIOBase):
    """Capture Python-level stdout/stderr into a job's log buffer."""

    def __init__(self, job: Job):
        self.job = job
        self.buf = ""

    def write(self, s):
        self.buf += s
        while "\n" in self.buf or "\r" in self.buf:
            for sep in ("\n", "\r"):
                if sep in self.buf:
                    line, self.buf = self.buf.split(sep, 1)
                    self.job.log(line)
                    break
        return len(s)

    def flush(self):
        pass


def _run_job(job: Job, fn):
    job.status = "running"
    job.started = time.time()
    try:
        result = fn(job)
        job.finish(result=result)
    except Exception as exc:  # noqa: BLE001 - surface every failure in the UI
        job.log(traceback.format_exc())
        job.finish(error=f"{type(exc).__name__}: {exc}", status="error")


def start_job(kind: str, title: str, fn) -> Job:
    job = Job(kind, title)
    with JOBS_LOCK:
        JOBS[job.id] = job
        old = [j for j in JOBS.values() if j.finished]
        old.sort(key=lambda j: j.finished)
        for j in old[: max(0, len(JOBS) - MAX_JOBS)]:
            JOBS.pop(j.id, None)
    threading.Thread(target=_run_job, args=(job, fn), daemon=True).start()
    return job


def num(cfg, key, cast, default=None):
    raw = cfg.get(key)
    if raw is None or str(raw).strip() == "":
        return default
    try:
        return cast(str(raw).strip())
    except (TypeError, ValueError):
        return default


# ---------------------------------------------------------------------- inference
def run_inference(job: Job, cfg: dict):
    import torch
    from transformers import AutoTokenizer
    from airllm import AutoModel

    model_id = cfg.get("model", "").strip()
    if not model_id:
        raise ValueError("Model repo ID or local path is required.")

    with redirect_stdout(LogWriter(job)), redirect_stderr(LogWriter(job)):
        kwargs = {}
        device = (cfg.get("device") or "").strip()
        if device:
            kwargs["device"] = device
        dtype = cfg.get("dtype") or "auto"
        dtype_map = {
            "float32": torch.float32,
            "float16": torch.float16,
            "bfloat16": torch.bfloat16,
        }
        if dtype in dtype_map:
            kwargs["dtype"] = dtype_map[dtype]
        kwargs["max_seq_len"] = num(cfg, "max_seq_len", int, 512)
        shards = (cfg.get("layer_shards_saving_path") or "").strip()
        if shards:
            kwargs["layer_shards_saving_path"] = shards
        kwargs["profiling_mode"] = bool(cfg.get("profiling_mode"))
        comp = cfg.get("compression") or ""
        if comp in ("4bit", "8bit"):
            kwargs["compression"] = comp
        token = (cfg.get("hf_token") or "").strip()
        if token:
            kwargs["hf_token"] = token
        kwargs["prefetching"] = bool(cfg.get("prefetching", True))
        kwargs["delete_original"] = bool(cfg.get("delete_original"))
        kwargs["install_hooks"] = bool(cfg.get("install_hooks", True))
        kwargs["load_resident"] = bool(cfg.get("load_resident", True))
        kwargs["clean_memory_per_layer"] = bool(cfg.get("clean_memory_per_layer", True))

        job.log(f"Loading {model_id} with AirLLM streaming shards ...")
        model = AutoModel.from_pretrained(model_id, **kwargs)
        job.log(f"Model class: {type(model).__name__}; device: {getattr(model, 'device', device or 'auto')}")

        tok_kwargs = {"trust_remote_code": bool(cfg.get("trust_remote_code"))}
        if token:
            tok_kwargs["token"] = token
        tok = AutoTokenizer.from_pretrained(model_id, **tok_kwargs)

        prompt = cfg.get("prompt", "")
        use_chat = bool(cfg.get("use_chat_template")) and bool(getattr(tok, "chat_template", None))
        if use_chat:
            rendered = tok.apply_chat_template(
                [{"role": "user", "content": prompt}],
                add_generation_prompt=True,
                return_tensors="pt",
            )
            ids = rendered if isinstance(rendered, torch.Tensor) else tok(rendered, return_tensors="pt")["input_ids"]
        else:
            ids = tok(prompt, return_tensors="pt")["input_ids"]
        ids = ids.to(getattr(model, "device", "cpu"))

        gen = {
            "max_new_tokens": num(cfg, "max_new_tokens", int, 32),
            "do_sample": bool(cfg.get("do_sample")),
            "num_beams": num(cfg, "num_beams", int, 1),
            "use_cache": bool(cfg.get("use_cache", True)),
            "return_dict_in_generate": True,
        }
        if gen["do_sample"]:
            for key, cast in (("temperature", float), ("top_p", float), ("top_k", int),
                              ("repetition_penalty", float)):
                if cfg.get(key) not in (None, ""):
                    gen[key] = cast(cfg[key])
        job.log(f"Generating with {gen}")

        out = model.generate(ids, **gen)
        seqs = out.sequences if hasattr(out, "sequences") else out
        skip = bool(cfg.get("skip_special_tokens", True))
        texts = [tok.decode(s, skip_special_tokens=skip) for s in seqs]
        return {
            "model": model_id,
            "model_class": type(model).__name__,
            "device": str(getattr(model, "device", "auto")),
            "output": texts[0],
            "outputs": texts,
            "generated_tokens": seqs.shape[-1] - ids.shape[-1],
        }


# --------------------------------------------------------------------- checkpoint
def run_checkpoint(job: Job, cfg: dict):
    action = cfg.get("action")
    token = (cfg.get("hf_token") or "").strip() or None

    if action == "download":
        from huggingface_hub import snapshot_download
        repo_id = (cfg.get("repo_id") or "").strip()
        if not repo_id:
            raise ValueError("repo_id is required for download.")
        patterns = [p.strip() for p in (cfg.get("allow_patterns") or "").split(",") if p.strip()]
        kw = {"repo_id": repo_id}
        if patterns:
            kw["allow_patterns"] = patterns
        if token:
            kw["token"] = token
        job.log(f"Downloading {repo_id} (patterns={patterns or 'all'}) ...")
        path = snapshot_download(**kw)
        return {"downloaded_to": path}

    from airllm.utils import check_space, split_and_save_layers

    ckpt = (cfg.get("checkpoint_path") or "").strip()
    if not ckpt:
        raise ValueError("checkpoint_path is required.")
    shards = (cfg.get("layer_shards_saving_path") or "").strip() or None
    comp = cfg.get("compression") or None
    dirname = (cfg.get("splitted_model_dir_name") or "splitted_model").strip()
    kwargs = {
        "checkpoint_path": Path(ckpt),
        "layer_shards_saving_path": shards,
        "splitted_model_dir_name": dirname,
        "compression": comp,
    }

    with redirect_stdout(LogWriter(job)), redirect_stderr(LogWriter(job)):
        if action == "check_space":
            job.log(f"Checking free space for {ckpt} (compression={comp}) ...")
            check_space(**kwargs)
            return {"ok": True, "message": "Enough free space for the split."}
        if action == "split":
            layer_names = (cfg.get("layer_names_json") or "").strip()
            if layer_names:
                kwargs["layer_names"] = json.loads(layer_names)
            kwargs["delete_original"] = bool(cfg.get("delete_original"))
            if token:
                kwargs["hf_token"] = token
            job.log(f"Splitting {ckpt} -> {shards or ckpt}/{dirname} ...")
            split_and_save_layers(**kwargs)
            return {"ok": True, "message": f"Split written under {shards or ckpt}/{dirname}"}
    raise ValueError(f"Unknown checkpoint action: {action}")


# ------------------------------------------------------------------------- scripts
SCRIPTS = {
    "train_qwen38_lora": {
        "label": "Streamed LoRA - Qwen3.8-27B",
        "path": "air_llm/examples/train_qwen38_lora.py",
        "args": [
            {"n": "data", "label": "Training data (.jsonl)", "type": "text", "default": "sft_data.jsonl"},
            {"n": "model", "label": "Model repo/path", "type": "text", "default": ""},
            {"n": "device", "label": "Device", "type": "text", "default": "cpu"},
            {"n": "seq-len", "label": "Sequence length", "type": "number", "default": "512"},
            {"n": "epochs", "label": "Epochs", "type": "number", "default": "1"},
            {"n": "steps", "label": "Step cap (0 = all)", "type": "number", "default": "0"},
            {"n": "lora-r", "label": "LoRA rank", "type": "number", "default": "16"},
            {"n": "lora-alpha", "label": "LoRA alpha", "type": "number", "default": "32"},
            {"n": "lr", "label": "Learning rate", "type": "text", "default": "0.0001"},
            {"n": "ce-chunk-size", "label": "CE chunk size", "type": "number", "default": "1024"},
            {"n": "max-seq-len", "label": "Max seq len", "type": "number", "default": ""},
            {"n": "save-adapter", "label": "Adapter output path", "type": "text", "default": ""},
            {"n": "verbose", "label": "Verbose", "type": "flag"},
        ],
    },
    "train_qwen38_flash_next_lora": {
        "label": "Streamed LoRA - Qwen3.8-Flash-Next",
        "path": "air_llm/examples/train_qwen38_flash_next_lora.py",
        "args": [
            {"n": "data", "label": "Training data (.jsonl)", "type": "text", "default": "sft_data.jsonl"},
            {"n": "model", "label": "Model repo/path", "type": "text", "default": ""},
            {"n": "device", "label": "Device", "type": "text", "default": "cpu"},
            {"n": "seq-len", "label": "Sequence length", "type": "number", "default": "512"},
            {"n": "epochs", "label": "Epochs", "type": "number", "default": "1"},
            {"n": "steps", "label": "Step cap", "type": "number", "default": "0"},
            {"n": "lora-r", "label": "LoRA rank", "type": "number", "default": "16"},
            {"n": "lora-alpha", "label": "LoRA alpha", "type": "number", "default": "32"},
            {"n": "lr", "label": "Learning rate", "type": "text", "default": "0.0001"},
            {"n": "ce-chunk-size", "label": "CE chunk size", "type": "number", "default": "1024"},
            {"n": "max-seq-len", "label": "Max seq len", "type": "number", "default": ""},
            {"n": "save-adapter", "label": "Adapter output path", "type": "text", "default": ""},
            {"n": "packed-expert-lora", "label": "Packed expert LoRA", "type": "flag"},
            {"n": "keep-original", "label": "Keep original weights", "type": "flag"},
            {"n": "verbose", "label": "Verbose", "type": "flag"},
            {"n": "log-csv", "label": "Log CSV path", "type": "text", "default": ""},
        ],
    },
    "qlora": {
        "label": "QLoRA fine-tune (training/qlora.py)",
        "path": "training/qlora.py",
        "args": [
            {"n": "model_name_or_path", "label": "Base model", "type": "text", "default": ""},
            {"n": "dataset", "label": "Dataset", "type": "text", "default": ""},
            {"n": "output_dir", "label": "Output dir", "type": "text", "default": "./output"},
            {"n": "bits", "label": "Bits (4/8/16/32)", "type": "number", "default": "4"},
            {"n": "lora_r", "label": "LoRA rank", "type": "number", "default": "64"},
            {"n": "lora_alpha", "label": "LoRA alpha", "type": "number", "default": "16"},
            {"n": "learning_rate", "label": "Learning rate", "type": "text", "default": "0.0002"},
            {"n": "max_steps", "label": "Max steps", "type": "number", "default": "10000"},
            {"n": "per_device_train_batch_size", "label": "Batch size", "type": "number", "default": "1"},
            {"n": "source_max_len", "label": "Source max len", "type": "number", "default": "512"},
            {"n": "target_max_len", "label": "Target max len", "type": "number", "default": "512"},
        ],
    },
    "dpo": {
        "label": "QLoRA + DPO (rlhf/qlora_dpo.py)",
        "path": "rlhf/qlora_dpo.py",
        "args": [
            {"n": "model_name_or_path", "label": "Base model", "type": "text", "default": ""},
            {"n": "dataset", "label": "Dataset", "type": "text", "default": ""},
            {"n": "output_dir", "label": "Output dir", "type": "text", "default": "./output"},
            {"n": "bits", "label": "Bits", "type": "number", "default": "4"},
            {"n": "lora_r", "label": "LoRA rank", "type": "number", "default": "64"},
            {"n": "learning_rate", "label": "Learning rate", "type": "text", "default": "0.0002"},
            {"n": "max_steps", "label": "Max steps", "type": "number", "default": "10000"},
        ],
    },
    "longer_training": {
        "label": "Long-context training (anima_100k/longer_training.py)",
        "path": "anima_100k/longer_training.py",
        "args": [
            {"n": "model_name_or_path", "label": "Base model", "type": "text", "default": ""},
            {"n": "dataset", "label": "Dataset", "type": "text", "default": ""},
            {"n": "output_dir", "label": "Output dir", "type": "text", "default": "./output"},
            {"n": "bits", "label": "Bits", "type": "number", "default": "4"},
            {"n": "max_steps", "label": "Max steps", "type": "number", "default": "10000"},
        ],
    },
    "streaming_gpu_check": {
        "label": "Streaming GPU check / compare",
        "path": "air_llm/tests/test_streaming_gpu.py",
        "args": [
            {"n": "model", "label": "Model (required)", "type": "text", "default": ""},
            {"n": "prompt", "label": "Prompt", "type": "text", "default": "I like"},
            {"n": "max-new-tokens", "label": "Max new tokens", "type": "number", "default": "20"},
            {"n": "max-vram-gb", "label": "Max VRAM GB", "type": "number", "default": "4"},
            {"n": "compression", "label": "Compression", "type": "select", "default": "",
             "options": ["", "4bit", "8bit"]},
            {"n": "delete-original", "label": "Delete original", "type": "flag"},
            {"n": "compare", "label": "Compare vs full model", "type": "flag"},
        ],
    },
    "gen_star_history": {
        "label": "Generate README star history",
        "path": "scripts/gen_star_history.py",
        "args": [],
    },
    "dataset_lengths": {
        "label": "Check Chinese dataset lengths",
        "path": "scripts/test_cn_dataset_lenghts.py",
        "args": [],
    },
}


def script_command(cfg: dict, help_only=False) -> list[str]:
    sid = cfg.get("script")
    if sid not in SCRIPTS:
        raise ValueError(f"Unknown script: {sid}")
    script = SCRIPTS[sid]
    path = REPO / script["path"]
    if not path.is_file():
        raise FileNotFoundError(path)
    cmd = [sys.executable, "-u", str(path)]
    if help_only:
        return cmd + ["--help"]
    for spec in script["args"]:
        key = spec["n"]
        val = cfg.get(key)
        if spec["type"] == "flag":
            if val:
                cmd.append(f"--{key}")
            continue
        if val is None or str(val).strip() == "":
            continue
        cmd += [f"--{key}", str(val)]
    extra = (cfg.get("extra_args") or "").strip()
    if extra:
        cmd.extend(shlex.split(extra))
    return cmd


def run_script(job: Job, cfg: dict):
    help_only = bool(cfg.get("help_only"))
    cmd = script_command(cfg, help_only=help_only)
    shown = " ".join(shlex.quote(a) for a in cmd)
    job.log(f"$ {shown}")
    if not help_only:
        job.log("Working directory: " + str(REPO))
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(
        cmd, cwd=str(REPO), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, errors="replace",
    )
    job.proc = proc
    assert proc.stdout is not None
    for line in proc.stdout:
        job.log(line.rstrip("\r\n"))
    rc = proc.wait()
    job.proc = None
    return {"exit_code": rc, "command": shown, "ok": rc == 0}


# ---------------------------------------------------------------------- llama.cpp
LLAMA_VENDOR_ROOT = Path(r"C:\Users\One\Desktop\LLAMA.CPPUPGRADE_ALL\implementation\vendor")
GGUF_SEARCH_ROOTS = [
    Path(r"C:\Users\One\Desktop\LLAMA.CPPUPGRADE_ALL\models"),
    Path(r"C:\Users\One\Desktop"),
    Path(r"C:\Users\One\Downloads"),
]


def _build_number(path: Path) -> int:
    import re
    m = re.search(r"b(\d+)", path.parent.name) or re.search(r"b(\d+)", path.name)
    return int(m.group(1)) if m else 0


def discover_llama_cli() -> Path | None:
    candidates: list[Path] = []
    for root in (LLAMA_VENDOR_ROOT, REPO / "interface" / "vendor"):
        if root.is_dir():
            candidates.extend(root.glob("*/llama-cli.exe"))
            candidates.extend(root.glob("llama-cli.exe"))
    candidates = list(dict.fromkeys(candidates))
    if not candidates:
        return None
    return max(candidates, key=_build_number)


def _wsl_path(value: str) -> str:
    """Convert a Windows path to its /mnt/c/ form for commands inside WSL."""
    s = str(value).replace("\\", "/").strip()
    m = re.match(r"^([A-Za-z]):/(.*)$", s)
    if m:
        return "/mnt/" + m.group(1).lower() + "/" + m.group(2)
    return s


WSL_INFO_CACHE = None


def wsl_info():
    global WSL_INFO_CACHE
    if WSL_INFO_CACHE is not None:
        return WSL_INFO_CACHE
    exe = shutil.which("wsl.exe") or shutil.which("wsl")
    info = {"available": False, "binary": WSL_BIN, "version": None,
            "sensenova_supported": False, "note": ""}
    if not exe:
        info["note"] = "wsl.exe not on PATH"
        WSL_INFO_CACHE = info
        return info
    try:
        check = subprocess.run([exe, "-e", "bash", "-lc",
                                f'test -x {WSL_BIN} && echo yes || echo no'],
                               capture_output=True, text=True, timeout=20)
        info["available"] = "yes" in (check.stdout or "")
        if info["available"]:
            ver = subprocess.run([exe, "-e", WSL_BIN, "--version"],
                                 capture_output=True, text=True, timeout=20)
            info["version"] = (ver.stdout.strip() or ver.stderr.strip()).splitlines()[0]
            arch = subprocess.run([exe, "-e", "bash", "-lc",
                                   f'$(dirname {WSL_BIN})/test-llama-archs -a sensenova_loop'],
                                  capture_output=True, text=True, timeout=40)
            text = (arch.stdout or "") + (arch.stderr or "")
            info["sensenova_supported"] = "all 1 test(s) passed" in text
            info["note"] = "patched llama.cpp build with sensenova_loop support"
    except Exception as exc:  # noqa: BLE001
        info["note"] = f"{type(exc).__name__}: {exc}"
    WSL_INFO_CACHE = info
    return info


def discover_gguf(limit=40):
    found = []
    seen = set()
    for root in GGUF_SEARCH_ROOTS:
        if not root.is_dir():
            continue
        try:
            for p in root.rglob("*.gguf"):
                if p in seen or p.name.startswith("ggml-vocab-"):
                    continue
                seen.add(p)
                try:
                    size = p.stat().st_size
                except OSError:
                    size = 0
                if size < 10_000_000:  # tokenizer vocab files, not usable models
                    continue
                found.append({"path": str(p), "name": p.name, "size": size})
                if len(found) >= limit:
                    return sorted(found, key=lambda x: x["name"].lower())
        except (OSError, PermissionError):
            continue
    return sorted(found, key=lambda x: x["name"].lower())


def run_gguf(job: Job, cfg: dict):
    """One-shot llama-cli inference — never routed through llama-server /health.

    This is a local CLI process, not a persistent HTTP service: server readiness
    (wait_for_ready / watch_exit) applies only to the Serve manager.
    """
    cli = Path((cfg.get("llama_cli") or "").strip()) if cfg.get("llama_cli") else discover_llama_cli()
    if not cli or not cli.is_file():
        raise FileNotFoundError("llama-cli.exe not found. Install a llama.cpp build or set its path.")
    model = (cfg.get("gguf_model") or "").strip()
    if not model:
        raise ValueError("A GGUF model path is required.")

    # Fail fast on missing/empty/non-GGUF files before spawning the CLI.
    info = validate_gguf(model)
    job.log(f"GGUF validated: {info['path']} ({info['size_bytes']:,} bytes)")

    cmd = [str(cli), "-m", model, "-st"]  # no --log-disable: keep stderr/stdout visible
    prompt = cfg.get("prompt", "")
    cmd += ["-p", prompt]
    sys_prompt = (cfg.get("system_prompt") or "").strip()
    if sys_prompt:
        cmd += ["-sys", sys_prompt]
    for key, flag, cast in (
        ("max_new_tokens", "-n", int),
        ("threads", "-t", int),
        ("threads_batch", "-tb", int),
        ("ctx_size", "-c", int),
        ("n_gpu_layers", "-ngl", int),
        ("temperature", "--temp", float),
        ("top_k", "--top-k", int),
        ("top_p", "--top-p", float),
        ("repeat_penalty", "--repeat-penalty", float),
        ("repeat_last_n", "--repeat-last-n", int),
        ("seed", "--seed", int),
        ("parallel", "-np", int),
    ):
        value = cfg.get(key)
        if value not in (None, ""):
            cmd += [flag, str(cast(value))]
    for key, flag in (("cache_type_k", "-ctk"), ("cache_type_v", "-ctv")):
        value = (cfg.get(key) or "").strip()
        if value:
            cmd += [flag, value]
    fa = (cfg.get("flash_attn") or "").strip()
    if fa:
        cmd += ["-fa", fa]
    for flag_key in ("no_perf", "no_escape"):
        if cfg.get(flag_key):
            cmd.append("--" + flag_key)
    extra = (cfg.get("extra_args") or "").strip()
    if extra:
        cmd.extend(shlex.split(extra))

    job.log(f"$ {' '.join(shlex.quote(a) for a in cmd)}")
    job.log(f"llama.cpp: {_build_number(cli)} / model: {Path(model).name}")
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    proc = subprocess.Popen(
        cmd, cwd=str(cli.parent), env=env,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, bufsize=1, errors="replace",
    )
    job.proc = proc

    # Pump both pipes concurrently so a chatty stderr cannot deadlock stdout.
    out_lines: list[str] = []

    def _pump(stream, tag: str) -> None:
        if stream is None:
            return
        for raw in stream:
            line = raw.rstrip()
            if tag == "stdout":
                out_lines.append(line)
            job.log(f"[{tag}] {line}")

    pumps = [
        threading.Thread(target=_pump, args=(proc.stdout, "stdout"), daemon=True),
        threading.Thread(target=_pump, args=(proc.stderr, "stderr"), daemon=True),
    ]
    for thread in pumps:
        thread.start()
    rc = proc.wait()
    for thread in pumps:
        thread.join(timeout=10)
    job.proc = None
    if rc != 0:
        job.log(f"ERROR: llama-cli exited with code {rc}; see [stderr] lines above for details.")
    else:
        job.log("llama-cli finished with exit code 0")

    ansi = re.compile(chr(27) + r"\[[0-9;?]*[A-Za-z]")
    clean = [ansi.sub("", l) for l in out_lines]
    starts = [i for i, l in enumerate(clean) if l.lstrip().startswith("> ")]
    if starts:
        tail = clean[starts[-1] + 1:]
    else:
        tail = clean
    generated = []
    for line in tail:
        if not line.strip() or "[ Prompt:" in line or "Exiting..." in line:
            if generated:
                break
            continue
        generated.append(line)
    return {
        "exit_code": rc,
        "ok": rc == 0,
        "text": "\n".join(generated).strip(),
        "raw_output": "\n".join(clean),
        "command": " ".join(shlex.quote(a) for a in cmd),
    }


def run_llama_update(job: Job, cfg: dict):
    import json as _json
    import urllib.request
    import zipfile
    from io import BytesIO

    api = "https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=5"
    job.log("Checking llama.cpp releases ...")
    with urllib.request.urlopen(api, timeout=60) as resp:
        releases = _json.load(resp)
    # Pick the newest release that actually ships a Windows CPU x64 zip.
    latest = None
    for rel in releases:
        if any(a["name"].endswith("-bin-win-cpu-x64.zip") for a in rel.get("assets", [])):
            latest = rel
            break
    if latest is None:
        raise RuntimeError("No llama.cpp release with a win-cpu-x64 build was found.")
    tag = latest["tag_name"]
    asset = next(a for a in latest["assets"] if a["name"].endswith("-bin-win-cpu-x64.zip"))
    dest = LLAMA_VENDOR_ROOT / f"llama-{tag}"
    if dest.exists() and (dest / "llama-cli.exe").is_file():
        return {"build": _build_number(dest / "llama-cli.exe"), "tag": tag, "path": str(dest), "already_installed": True}
    job.log(f"Downloading {asset['name']} ({asset['size'] / 1e6:.1f} MB) ...")
    with urllib.request.urlopen(asset["browser_download_url"], timeout=600) as resp:
        data = resp.read()
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(BytesIO(data)) as z:
        z.extractall(dest)
    cli = dest / "llama-cli.exe"
    if not cli.is_file():
        raise RuntimeError("Downloaded archive has no llama-cli.exe")
    out = subprocess.run([str(cli), "--version"], capture_output=True, text=True, timeout=30)
    job.log(out.stdout.strip() or out.stderr.strip())
    return {"build": _build_number(cli), "tag": tag, "path": str(dest), "already_installed": False}


# ----------------------------------------------------------------------- colibri
COLIBRI_VERSION_CACHE = None


def colibri_catalog() -> dict:
    try:
        return json.loads(COLIBRI_CATALOG_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def colibri_launcher() -> Path:
    return COLIBRI_REPO / "c" / "coli"


def colibri_version():
    global COLIBRI_VERSION_CACHE
    if COLIBRI_VERSION_CACHE is not None:
        return COLIBRI_VERSION_CACHE
    launcher = colibri_launcher()
    if not launcher.is_file():
        COLIBRI_VERSION_CACHE = None
        return None
    try:
        out = subprocess.run([sys.executable, str(launcher), "--version"], cwd=str(COLIBRI_REPO),
                             capture_output=True, text=True, timeout=30)
        COLIBRI_VERSION_CACHE = (out.stdout.strip() or out.stderr.strip()).splitlines()[0]
    except Exception:  # noqa: BLE001
        COLIBRI_VERSION_CACHE = "unknown"
    return COLIBRI_VERSION_CACHE


def run_colibri(job: Job, cfg: dict):
    sub = (cfg.get("subcommand") or "").strip()
    catalog = colibri_catalog()
    if sub not in catalog:
        raise ValueError(f"Unknown colibri subcommand: {sub}")
    launcher = colibri_launcher()
    if not launcher.is_file():
        raise FileNotFoundError(launcher)

    cmd = [sys.executable, str(launcher), sub]
    fields = cfg.get("fields") or {}
    for spec in catalog[sub]["args"]:
        name = spec["name"]
        if name in ("--help", "-h"):
            continue
        value = fields.get(name)
        if spec.get("type") == "flag":
            if value:
                cmd.append(name)
        elif value is not None and str(value).strip() != "":
            cmd += [name, str(value).strip()]
    if cfg.get("help_only"):
        cmd.append("--help")
    positional = (cfg.get("positional") or "").strip()
    if positional:
        cmd.extend(shlex.split(positional))
    extra = (cfg.get("extra_args") or "").strip()
    if extra:
        cmd.extend(shlex.split(extra))

    shown = " ".join(shlex.quote(a) for a in cmd)
    job.log(f"$ {shown}")
    job.log(f"cwd: {COLIBRI_REPO}")
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(
        cmd, cwd=str(COLIBRI_REPO), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True, bufsize=1, errors="replace",
    )
    job.proc = proc
    assert proc.stdout is not None
    for line in proc.stdout:
        job.log(line.rstrip("\r\n"))
    rc = proc.wait()
    job.proc = None
    return {"exit_code": rc, "ok": rc == 0, "command": shown}


# -------------------------------------------------------------------- loop9b-turbo
LOOP9B_COMMANDS = {
    "build": {
        "label": "build.sh — clone + patch + build llama.cpp",
        "path": "scripts/build.sh", "kind": "bash",
        "fields": [
            {"n": "TARGET", "label": "Target", "mode": "env", "type": "select",
             "options": ["master", "opensensenova"], "default": "master"},
            {"n": "WORK", "label": "Work directory", "mode": "env", "type": "text",
             "default": "", "placeholder": "default: ~/src/loop9b-work"},
            {"n": "LLAMA_SENSENOVA_FUSED_MHC", "label": "Fused mHC (0/1)", "mode": "env",
             "type": "select", "options": ["", "1", "0"], "default": "1"},
        ],
        "note": "Clones upstream into a work directory outside the repo, applies patches and builds. Long-running.",
    },
    "bench_chozen": {
        "label": "bench-chozen.sh — A/B + thread sweep",
        "path": "scripts/bench-chozen.sh", "kind": "bash",
        "fields": [
            {"n": "PATCH", "label": "Patch file", "mode": "pos", "type": "text",
             "default": "patches/llama.cpp-master-ae6a7ad/0001-sensenova-loop-and-fused-mhc.patch"},
            {"n": "MODEL", "label": "SenseNova-Loop-9B GGUF", "mode": "pos", "type": "text", "default": ""},
            {"n": "THREADS", "label": "Threads", "mode": "env", "type": "number", "default": "4"},
            {"n": "SRC", "label": "Source tree", "mode": "env", "type": "text", "default": ""},
            {"n": "LLAMA_SENSENOVA_FUSED_MHC", "label": "Fused mHC (0/1)", "mode": "env",
             "type": "select", "options": ["", "1", "0"], "default": "1"},
        ],
        "note": "Correctness test, fused vs reference A/B, thread sweep and verify cost.",
    },
    "verify": {
        "label": "verify.sh — full correctness harness",
        "path": "scripts/verify.sh", "kind": "bash",
        "fields": [
            {"n": "BIN", "label": "llama.cpp build/bin", "mode": "env", "type": "text", "default": ""},
            {"n": "WORK", "label": "Work dir", "mode": "env", "type": "text", "default": ""},
            {"n": "LLAMA_SENSENOVA_FUSED_MHC", "label": "Fused mHC (0/1)", "mode": "env",
             "type": "select", "options": ["", "1", "0"], "default": "1"},
            {"n": "LLAMA_SENSENOVA_FUSED_PROJ", "label": "Fused projection (0/1)", "mode": "env",
             "type": "select", "options": ["", "1", "0"], "default": ""},
        ],
        "note": "Runs every check in ROADMAP.md. Needs a built llama.cpp and test GGUFs.",
    },
    "bench_multiturn": {
        "label": "bench_multiturn.sh — prompt reuse",
        "path": "tools/bench_multiturn.sh", "kind": "bash",
        "fields": [
            {"n": "SERVER", "label": "llama-server executable", "mode": "pos", "type": "text", "default": ""},
            {"n": "MODEL", "label": "GGUF model", "mode": "pos", "type": "text", "default": ""},
            {"n": "LABEL", "label": "Label", "mode": "pos", "type": "text", "default": "default"},
            {"n": "PORT", "label": "Port", "mode": "env", "type": "number", "default": "8711"},
        ],
        "note": "Replays four agent turns and reports prompt tokens reprocessed per turn.",
    },
    "universal_build": {
        "label": "universal/build.sh — build + test portable layer",
        "path": "universal/build.sh", "kind": "bash", "cwd": "universal",
        "fields": [
            {"n": "GGML_DIR", "label": "GGML_DIR (optional)", "mode": "env", "type": "text", "default": ""},
        ],
        "note": "Builds the standalone universal layer and runs its 43 checks.",
    },
    "make_skeleton": {
        "label": "make_loop_skeleton.py — graph-overhead GGUF",
        "path": "tools/make_loop_skeleton.py", "kind": "python",
        "fields": [
            {"n": "SRC", "label": "Source GGUF", "mode": "pos", "type": "text", "default": ""},
            {"n": "DST", "label": "Output GGUF", "mode": "pos", "type": "text", "default": ""},
        ],
        "note": "Tiny weights with Loop-9B's real 56-visit plan; isolates graph overhead.",
    },
    "make_fullsize": {
        "label": "make_loop_fullsize.py — bandwidth-realistic GGUF",
        "path": "tools/make_loop_fullsize.py", "kind": "python",
        "fields": [
            {"n": "DST", "label": "Output GGUF", "mode": "pos", "type": "text", "default": ""},
            {"n": "TEMPLATE", "label": "Tiny template GGUF", "mode": "pos", "type": "text", "default": ""},
        ],
        "note": "Full-size random-weight Q4_K Loop-9B for realistic timing.",
    },
    "verify_mtp": {
        "label": "verify_mtp.py — MTP exactness / speed",
        "path": "tools/verify_mtp.py", "kind": "python",
        "fields": [
            {"n": "SERVER", "label": "llama-server executable", "mode": "pos", "type": "text", "default": ""},
            {"n": "MODEL", "label": "GGUF model", "mode": "pos", "type": "text", "default": ""},
            {"n": "LABEL", "label": "Label", "mode": "pos", "type": "text", "default": "MTP"},
        ],
        "note": "Extra flags become --spec-type draft-mtp etc.",
    },
    "verify_parallel": {
        "label": "verify_parallel.py — parallel slots",
        "path": "tools/verify_parallel.py", "kind": "python",
        "fields": [
            {"n": "SERVER", "label": "llama-server executable", "mode": "pos", "type": "text", "default": ""},
            {"n": "MODEL", "label": "GGUF model", "mode": "pos", "type": "text", "default": ""},
            {"n": "LABEL", "label": "Label", "mode": "pos", "type": "text", "default": "2 slots"},
        ],
        "note": "Compares aggregate tok/s with one and two slots.",
    },
}

LOOP9B_DOCS = {
    "README.md": "README.md",
    "ROADMAP.md": "ROADMAP.md",
    "docs/results.md": "docs/results.md",
    "docs/external-review.md": "docs/external-review.md",
    "universal/README.md": "universal/README.md",
    "reference/README.md": "reference/README.md",
}


def _msys_path(value) -> str:
    """Git-bash cannot run a native C:\\... script path; convert to /c/... form."""
    s = str(value).replace("\\", "/")
    m = re.match(r"^([A-Za-z]):/(.*)$", s)
    return f"/{m.group(1).lower()}/{m.group(2)}" if m else s


def _bash_arg(value, field_name: str) -> str:
    if field_name in {"BIN", "WORK", "SRC", "MODEL", "SERVER", "PATCH", "TEMPLATE",
                      "DST", "GGML_DIR", "LLAMA_SRC"}:
        return _msys_path(value)
    return str(value)


LOOP9B_WORK_DEFAULT = "/c/Users/One/src/loop9b-work"


def _loop9b_work_dir(value) -> str:
    """Normalise a work directory to the MSYS path bash scripts expect."""
    raw = str(value or "").strip()
    if raw.startswith("~"):
        raw = "/c/Users/One" + raw[1:]
    if raw in ("", "/c/Users/One", "/c/Users/One/"):
        return LOOP9B_WORK_DEFAULT
    if raw.endswith("/src/loop9b-work"):
        return LOOP9B_WORK_DEFAULT
    return raw


def _loop9b_toolchain_paths() -> list[str]:
    """Locate CMake/Ninja/MinGW even when the panel started before winget updated PATH."""
    dirs: list[Path] = [Path(r"C:\Program Files\CMake\bin")]
    winget = Path.home() / "AppData" / "Local" / "Microsoft" / "WinGet" / "Packages"
    if winget.is_dir():
        for pattern, exe in (("Ninja-build*", "ninja.exe"),
                             ("BrechtSanders.WinLibs*", "g++.exe")):
            for pkg in winget.glob(pattern):
                for hit in pkg.rglob(exe):
                    dirs.append(hit.parent)
    for fallback in (Path("C:/Users/One/AppData/Local/hermes/tools/winlibs/mingw64/bin"),
                     Path("C:/msys64/ucrt64/bin"), Path("C:/mingw64/bin"),
                     Path("C:/Program Files/LLVM/bin")):
        dirs.append(fallback)
    seen, out = set(), []
    for d in dirs:
        key = str(d).lower()
        if key in seen or not d.is_dir():
            continue
        if not any((d / exe).is_file() for exe in ("cmake.exe", "ninja.exe", "g++.exe", "gcc.exe")):
            continue
        seen.add(key)
        out.append(str(d))
    return out


def run_loop9b(job: Job, cfg: dict):
    sid = cfg.get("command")
    spec = LOOP9B_COMMANDS.get(sid)
    if not spec:
        raise ValueError(f"Unknown loop9b command: {sid}")
    path = LOOP9B_REPO / spec["path"]
    if not path.is_file():
        raise FileNotFoundError(path)
    values = cfg.get("fields") or {}
    if spec["kind"] == "bash":
        # Windows path for bash.EXE; MSYS path conversion stays enabled so
        # native git.exe receives C:/... instead of writing under C:\c\...
        cmd = [BASH_EXE, str(path)]
        cwd = str(LOOP9B_REPO / spec["cwd"]) if spec.get("cwd") else str(LOOP9B_REPO)
    else:
        cmd = [sys.executable, str(path)]
        cwd = str(LOOP9B_REPO)
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    for field in spec["fields"]:
        value = values.get(field["n"])
        if value is None or str(value).strip() == "":
            continue
        if field["mode"] == "env":
            env[field["n"]] = str(value).strip()
        else:
            cmd.append(str(value).strip())
    # Loop9B turbo env: always present, with safe defaults and ~ expansion.
    env["TARGET"] = str(values.get("TARGET") or env.get("TARGET") or "master").strip()
    work_dir = _loop9b_work_dir(
        values.get("WORK") or values.get("WORK_DIR")
        or env.get("WORK") or env.get("WORK_DIR") or LOOP9B_WORK_DEFAULT
    )
    env["WORK_DIR"] = work_dir
    # build.sh reads WORK, not WORK_DIR; always set both so the default is stable.
    env["WORK"] = work_dir
    env["LLAMA_SENSENOVA_FUSED_MHC"] = str(
        values.get("LLAMA_SENSENOVA_FUSED_MHC")
        or env.get("LLAMA_SENSENOVA_FUSED_MHC") or "1"
    ).strip()
    extra = (cfg.get("extra_args") or "").strip()
    if extra:
        cmd.extend(shlex.split(extra))
    if spec["kind"] == "bash":
        # These inherited flags make native git.exe treat /c/Users/... as a
        # literal path and clone into C:\c\Users\... instead of C:\Users\...
        for key in ("MSYS_NO_PATHCONV", "MSYS2_ARG_CONV_EXCL"):
            env.pop(key, None)
        tool_paths = _loop9b_toolchain_paths()
        if tool_paths:
            env["PATH"] = os.pathsep.join(tool_paths + [env.get("PATH", "")])
            job.log("toolchain: " + os.pathsep.join(tool_paths))
    for key in ("TARGET", "WORK", "WORK_DIR", "LLAMA_SENSENOVA_FUSED_MHC"):
        job.log(f"env {key}={env[key]}")
    job.log("$ " + " ".join(shlex.quote(a) for a in cmd))
    job.log("cwd: " + cwd)
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, bufsize=1, errors="replace")
    job.proc = proc
    assert proc.stdout is not None
    for line in proc.stdout:
        job.log(line.rstrip("\r\n"))
    rc = proc.wait()
    job.proc = None
    return {"exit_code": rc, "ok": rc == 0, "command": " ".join(shlex.quote(a) for a in cmd)}


# ----------------------------------------------------------------------- services
class Service:
    def __init__(self, sid, kind, title, model, host, port, command, proc, model_id=""):
        self.id = sid
        self.kind = kind
        self.title = title
        self.model = model
        self.host = host
        self.port = port
        self.command = command
        self.proc = proc
        self.model_id = model_id
        self.logs: list[str] = []
        self.started = time.time()
        self.lock = threading.Lock()
        self.ready = False
        self.readiness = LOADING_STATUS
        self.ready_error = None
        self.exit_code = None

    def log(self, text):
        with self.lock:
            for line in str(text).splitlines() or [""]:
                self.logs.append(line.rstrip("\r"))
            if len(self.logs) > 2000:
                del self.logs[: len(self.logs) - 2000]

    def public(self):
        with self.lock:
            status = "running" if self.proc.poll() is None else "exited"
            result = {
                "id": self.id, "kind": self.kind, "title": self.title,
                "model": self.model, "host": self.host, "port": self.port,
                "model_id": self.model_id, "pid": self.proc.pid,
                "status": status, "command": self.command,
                "logs": self.logs[-80:], "started": self.started,
            }
            result.update(readiness_public(self))
            return result


SERVICES: dict[str, Service] = {}
SERVICES_LOCK = threading.Lock()


def _service_log_loop(service: Service):
    assert service.proc.stdout is not None
    for line in service.proc.stdout:
        service.log(line.rstrip("\r\n"))


def start_service(kind: str, cfg: dict) -> Service:
    host = (cfg.get("host") or "127.0.0.1").strip()
    port = int(cfg.get("port") or 8000)
    ctx = (cfg.get("ctx") or "").strip()
    extra = (cfg.get("extra_args") or "").strip()
    model_id = (cfg.get("model_id") or "").strip()
    fields = cfg.get("fields") or {}
    cmd = []

    if kind == "colibri":
        launcher = colibri_launcher()
        if not launcher.is_file():
            raise FileNotFoundError(launcher)
        cmd = [sys.executable, str(launcher), "serve", "--host", host, "--port", str(port)]
        for spec in colibri_catalog().get("serve", {}).get("args", []):
            name = spec["name"]
            if name in ("--help", "-h", "--host", "--port", "--model-id"):
                continue
            value = fields.get(name)
            if spec.get("type") == "flag":
                if value:
                    cmd.append(name)
            elif value is not None and str(value).strip() != "":
                cmd += [name, str(value).strip()]
        if model_id:
            cmd += ["--model-id", model_id]
        cwd = str(COLIBRI_REPO)
        title = "colibri serve"
        model = fields.get("--model", "") or "(configured model)"
    elif kind == "llama":
        cli = Path((cfg.get("llama_cli") or "").strip()) if cfg.get("llama_cli") else discover_llama_cli()
        if not cli or not cli.is_file():
            raise FileNotFoundError("llama-server.exe / llama.cpp build not found")
        exe = cli.parent / "llama-server.exe"
        if not exe.is_file():
            raise FileNotFoundError(exe)
        model = (cfg.get("model") or "").strip()
        validate_gguf(model)
        cmd = [str(exe), "-m", model, "--host", host, "--port", str(port)]
        if ctx:
            cmd += ["-c", ctx]
        threads = (cfg.get("threads") or "").strip()
        if threads:
            cmd += ["-t", threads]
        ngl = (cfg.get("n_gpu_layers") or "").strip()
        if ngl:
            cmd += ["-ngl", ngl]
        cwd = str(cli.parent)
        title = "llama-server"
        model_id = model_id or Path(model).name
    elif kind == "sensenova":
        wsl = wsl_info()
        if not wsl["available"]:
            raise RuntimeError("WSL patched llama.cpp build is not available: " + wsl["note"])
        model = (cfg.get("model") or "").strip()
        if not model:
            raise ValueError("A SenseNova-Loop-9B GGUF path is required.")
        validate_gguf(model)
        cmd = ["wsl.exe", "-e", WSL_BIN, "-m", _wsl_path(model),
               "--host", host, "--port", str(port)]
        if ctx:
            cmd += ["-c", ctx]
        threads = (cfg.get("threads") or "").strip()
        if threads:
            cmd += ["-t", threads]
        cwd = str(REPO)
        title = "SenseNova Loop-9B (WSL)"
        model_id = model_id or Path(model).name
    else:
        raise ValueError(f"Unknown service kind: {kind}")

    if extra:
        cmd.extend(shlex.split(extra))
    shown = " ".join(shlex.quote(a) for a in cmd)
    env = dict(os.environ)
    env["PYTHONUNBUFFERED"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    proc = subprocess.Popen(cmd, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                            text=True, bufsize=1, errors="replace")
    sid = uuid.uuid4().hex[:10]
    service = Service(sid, kind, title, model, host, port, shown, proc, model_id)
    service.log(f"$ {shown}")
    service.log(f"cwd: {cwd}")
    with SERVICES_LOCK:
        SERVICES[sid] = service
    threading.Thread(target=_service_log_loop, args=(service,), daemon=True).start()
    threading.Thread(target=watch_exit, args=(service,), daemon=True).start()
    return service


def stop_service(sid: str, remove=False) -> Service:
    service = SERVICES.get(sid)
    if not service:
        raise KeyError(sid)
    if service.proc.poll() is None:
        service.proc.terminate()
        try:
            service.proc.wait(timeout=6)
        except subprocess.TimeoutExpired:
            service.proc.kill()
            service.proc.wait(timeout=6)
        service.log("[stopped]")
    if remove:
        with SERVICES_LOCK:
            SERVICES.pop(sid, None)
    return service


def _service_request(sid: str, path: str, body=None, timeout=30):
    service = SERVICES.get(sid)
    if not service:
        raise KeyError(sid)
    url = f"http://{service.host}:{service.port}{path}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method="POST" if body is not None else "GET",
                                 headers={"Content-Type": "application/json"} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            payload = json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:1000]
        raise RuntimeError(f"HTTP {exc.code} from {path}: {detail}")
    except urllib.error.URLError as exc:
        raise RuntimeError(f"Server at {url} is not reachable yet: {exc.reason}")
    return payload


def service_chat(sid: str, cfg: dict, log=None):
    service = SERVICES.get(sid)
    if not service:
        raise KeyError(sid)
    progress = log if log is not None else service.log
    if getattr(service, "kind", "llama") in ("llama", "sensenova"):
        wait_for_ready(
            service, progress,
            timeout=max(180, int(cfg.get("readiness_timeout") or 180)),
        )
    progress(f"POST http://{service.host}:{service.port}/v1/chat/completions")
    model_id = (cfg.get("model_id") or "").strip() or service.model_id
    if not model_id:
        models = _service_request(sid, "/v1/models", timeout=15)
        data = models.get("data") or []
        if not data:
            raise RuntimeError("The server reports no models in /v1/models.")
        model_id = data[0].get("id", "")
        service.model_id = model_id
    messages = []
    system = cfg.get("system", "")
    if system:
        messages.append({"role": "system", "content": system})
    history = cfg.get("history")
    if history:
        try:
            parsed = json.loads(history) if isinstance(history, str) else history
            if isinstance(parsed, list):
                messages.extend({"role": m.get("role", "user"), "content": m.get("content", "")}
                                for m in parsed if m.get("content"))
        except (ValueError, TypeError):
            pass
    messages.append({"role": "user", "content": cfg.get("prompt", "")})
    body = {
        "model": model_id,
        "messages": messages,
        "max_tokens": int(cfg.get("max_tokens") or 128),
        "temperature": float(cfg.get("temperature") or 0),
        "stream": False,
    }
    body["messages"] = [m for m in body["messages"] if m["content"]]
    payload = _service_request(sid, "/v1/chat/completions", body,
                               timeout=int(cfg.get("timeout") or 300))
    choice = (payload.get("choices") or [{}])[0]
    message = choice.get("message") or {}
    text = message.get("content") or choice.get("text") or ""
    return {"model": model_id, "text": text, "usage": payload.get("usage"), "raw": payload}


# -------------------------------------------------------------------------- routes
@app.get("/")
def index():
    return render_template("index.html")


# ------------------------------------------------------ model catalog / download
# Local library, Ollama, and Hugging Face downloads all run through this panel
# so the React shell can render and stream one consistent UI.

def _model_download_jobs() -> list[dict]:
    with JOBS_LOCK:
        return [j.public() for j in JOBS.values() if j.kind == "model_download"]


@app.get("/api/models")
def api_models():
    try:
        ollama = list_ollama()
    except Exception:
        ollama = []
    try:
        local = scan_local_models()
    except Exception:
        local = []
    return jsonify({
        "sources": {
            "local": "file-system",
            "ollama": "ollama-api",
            "huggingface": "huggingface-api",
        },
        "local": local,
        "ollama": ollama,
    })


def _start_model_download(kind: str, title: str, fn):
    job = start_job(kind, title, fn)
    return jsonify({"id": job.id, "status": job.status})


@app.post("/api/model/download")
def api_model_download():
    cfg = request.get_json(force=True) or {}
    source = str(cfg.get("source") or "").lower()
    if source == "hf":
        return _start_model_download(
            "model_download", f"HF download {cfg.get('repo_id','-')}", lambda j: hf_download(j, cfg)
        )
    if source == "ollama":
        return _start_model_download(
            "model_download", f"ollama pull {cfg.get('model','-')}", lambda j: ollama_pull(j, cfg)
        )
    return jsonify({"error": "source must be `hf` or `ollama`"}), 400


@app.post("/api/model/remove")
def api_model_remove():
    cfg = request.get_json(force=True) or {}
    raw = cfg.get("path") or cfg.get("name") or ""
    path = Path(str(raw).strip())
    if not path.exists():
        return jsonify({"error": "model path not found"}), 404
    if path.is_dir():
        shutil.rmtree(path)
    else:
        path.unlink()
    return jsonify({"ok": True, "removed": str(path)})


@app.get("/api/model/downloads")
def api_model_downloads():
    return jsonify({"downloads": _model_download_jobs()})


@app.delete("/api/model/downloads/<job_id>")
def api_model_download_remove(job_id):
    """Remove one download job from the in-memory job list."""
    with JOBS_LOCK:
        job = JOBS.get(job_id)
        if not job or job.kind != "model_download":
            return jsonify({"error": "unknown download job"}), 404
        if job.proc and job.proc.poll() is None:
            job.proc.terminate()
        JOBS.pop(job_id, None)
    return jsonify({"ok": True, "removed": job_id})


@app.post("/api/model/downloads/clear")
def api_model_downloads_clear():
    """Clear all download jobs (or just `id` / `job_id` when supplied)."""
    cfg = request.get_json(silent=True) or {}
    job_id = str(cfg.get("id") or cfg.get("job_id") or "").strip()
    if job_id:
        return api_model_download_remove(job_id)
    removed: list[str] = []
    with JOBS_LOCK:
        for jid, job in list(JOBS.items()):
            if job.kind != "model_download":
                continue
            if job.proc and job.proc.poll() is None:
                job.proc.terminate()
            JOBS.pop(jid, None)
            removed.append(jid)
    return jsonify({"ok": True, "removed": removed})


def ollama_test() -> dict:
    """Probe the local Ollama HTTP API and return connectivity + model count."""
    base = os.environ.get("OLLAMA_BASE", "http://127.0.0.1:11434").rstrip("/")
    try:
        import urllib.request
        import urllib.error
        import json

        with urllib.request.urlopen(
            urllib.request.Request(base + "/v1/models", method="GET"),
            timeout=3,
        ) as r:
            data = json.load(r)
            models = data.get("data") or []
            return {"up": True, "models_count": len(models), "base": base, "status": "ok"}
    except urllib.error.HTTPError as exc:  # pragma: no cover
        return {"up": False, "models_count": 0, "base": base, "status": "http_error", "detail": f"HTTP {exc.code} {exc.reason}"}
    except urllib.error.URLError as exc:  # pragma: no cover
        return {"up": False, "models_count": 0, "base": base, "status": "timeout", "detail": str(exc.reason)}
    except Exception as exc:  # pragma: no cover
        return {"up": False, "models_count": 0, "base": base, "status": "error", "detail": type(exc).__name__ + ": " + str(exc)}


@app.post("/api/ollama/test")
def api_ollama_test():
    cfg = request.get_json(force=True) or {}
    base = str(cfg.get("base") or os.environ.get("OLLAMA_BASE", "http://127.0.0.1:11434")).rstrip("/")
    os.environ["OLLAMA_BASE"] = base
    return jsonify(ollama_test())


# -------------------------------------------------- local-models process manager
@app.get("/api/local-studio/status")
def api_local_studio_status():
    return jsonify(studio.status())


@app.post("/api/local-studio/start")
def api_local_studio_start():
    return jsonify(studio.start())


@app.post("/api/local-studio/stop")
def api_local_studio_stop():
    return jsonify(studio.stop())


# ------------------------------------------------------ local-models reverse proxy
# The React/Node app runs independently on 127.0.0.1:3210.  Everything it needs
# is exposed through this panel at /local-models/ so the iframe is same-origin.
# urllib.request is used exclusively (no shell=True, no subprocess).
LOCAL_MODELS_BASE = os.environ.get(
    "AIRLLM_LOCAL_MODELS_BASE", "http://127.0.0.1:3210"
).rstrip("/")
LOCAL_MODELS_PREFIX = "/local-models"
LOCAL_MODELS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]

_HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade", "content-length",
    "content-encoding",
}

# Runtime shim for URLs generated inside bundled JavaScript at runtime (fetch,
# XHR, EventSource).  Absolute root paths from the Node app are rebased under
# /local-models/; already-prefixed and cross-origin URLs are left alone.
_LOCAL_MODELS_SHIM = """<script data-local-models-shim>
(function () {
  var P = '/local-models';
  function fix(u) {
    if (typeof u !== 'string' || !u || u.charAt(0) !== '/') return u;
    if (u.indexOf('//') === 0 || u === P || u.indexOf(P + '/') === 0) return u;
    return P + u;
  }
  function fixAny(u) {
    if (typeof u !== 'string') return u;
    try {
      var origin = location.origin;
      if (u.indexOf(origin + '/') === 0) return origin + fix(u.slice(origin.length));
    } catch (e) {}
    return fix(u);
  }
  var nativeFetch = window.fetch;
  if (nativeFetch) {
    window.fetch = function (input, init) {
      if (typeof input === 'string') return nativeFetch.call(this, fixAny(input), init);
      if (typeof Request !== 'undefined' && input instanceof Request) {
        var fixed = fixAny(input.url);
        if (fixed !== input.url) input = new Request(fixed, input);
      }
      return nativeFetch.call(this, input, init);
    };
  }
  var nativeOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    arguments[1] = fixAny(url);
    return nativeOpen.apply(this, arguments);
  };
  if (window.EventSource) {
    var NativeEventSource = window.EventSource;
    function ShimEventSource(url, config) {
      return new NativeEventSource(fixAny(url), config);
    }
    ShimEventSource.prototype = NativeEventSource.prototype;
    window.EventSource = ShimEventSource;
  }
})();
</script>"""

_HTML_ATTR_RE = re.compile(r"""(?i)((?:src|href|action|poster)\s*=\s*)(["'])/""")
_JS_PATH_RE = re.compile(r"""(["'`])/(api|assets|src|node_modules|@vite|@react-refresh|@id|@fs)(?=["'`/-])""")
_CSS_URL_RE = re.compile(r"""(?i)(url\(\s*["']?)/""")


def _rewrite_local_models_body(text: str, kind: str) -> str:
    """Rebase absolute paths in the Node app's HTML/JS/CSS onto the proxy."""
    if kind == "html":
        # Rewrite absolute URLs BEFORE inserting the <base> tag; otherwise the
        # inserter's own href="/local-models/" gets prefixed a second time.
        text = _HTML_ATTR_RE.sub(lambda m: m.group(1) + m.group(2) + LOCAL_MODELS_PREFIX + "/", text)
        # <base> keeps relative asset URLs inside /local-models/; the shim
        # handles fetch/XHR/EventSource for URLs built at runtime.
        text = re.sub(
            r"(?i)(<head\b[^>]*>)",
            lambda m: m.group(1) + '<base href="/local-models/">' + _LOCAL_MODELS_SHIM,
            text,
            count=1,
        )
    elif kind == "js":
        text = _JS_PATH_RE.sub(lambda m: m.group(1) + LOCAL_MODELS_PREFIX + "/" + m.group(2), text)
    elif kind == "css":
        text = _CSS_URL_RE.sub(lambda m: m.group(1) + LOCAL_MODELS_PREFIX + "/", text)
    return text


def _proxy_headers():
    headers = {"Accept-Encoding": "identity"}
    for key, value in request.headers.items():
        low = key.lower()
        if low in _HOP_BY_HOP or low in ("host", "content-length", "accept-encoding"):
            continue
        headers[key] = value
    return headers


@app.route(LOCAL_MODELS_PREFIX, defaults={"path": ""}, methods=LOCAL_MODELS_METHODS)
@app.route(LOCAL_MODELS_PREFIX + "/", defaults={"path": ""}, methods=LOCAL_MODELS_METHODS)
@app.route(LOCAL_MODELS_PREFIX + "/<path:path>", methods=LOCAL_MODELS_METHODS)
def local_models_proxy(path):
    """Transparent same-origin reverse proxy for the Local Models React app.

    GET/POST/DELETE and all other methods are forwarded with urllib.request.
    text/event-stream responses (notably /api/chat) are relayed chunk by chunk
    so SSE tokens arrive live in the browser instead of being buffered.
    """
    target = LOCAL_MODELS_BASE + "/" + path.lstrip("/")
    if request.query_string:
        target += "?" + request.query_string.decode("latin-1")
    body = request.get_data() if request.method not in ("GET", "HEAD", "OPTIONS") else None
    req = urllib.request.Request(
        target, data=body, headers=_proxy_headers(), method=request.method
    )
    try:
        upstream = urllib.request.urlopen(req, timeout=90)
    except urllib.error.HTTPError as exc:
        upstream = exc  # HTTPError is a readable file-like response
    except (urllib.error.URLError, OSError, ValueError) as exc:
        return jsonify({
            "error": "Local Models app unreachable at %s: %s" % (LOCAL_MODELS_BASE, exc)
        }), 502

    status = getattr(upstream, "status", None) or upstream.getcode() or 200
    headers = {}
    for key, value in upstream.headers.items():
        if key.lower() not in _HOP_BY_HOP:
            headers[key] = value
    content_type = upstream.headers.get("Content-Type", "")
    is_sse = "text/event-stream" in content_type.lower()
    if is_sse:
        headers["Cache-Control"] = "no-cache, no-transform"
        headers["X-Accel-Buffering"] = "no"

    def relay():
        try:
            while True:
                chunk = upstream.read(4096)
                if not chunk:
                    break
                yield chunk
        finally:
            try:
                upstream.close()
            except Exception:  # noqa: BLE001
                pass

    if request.method == "HEAD":
        upstream.close()
        return Response(b"", status=status, headers=headers)
    if is_sse:
        return Response(stream_with_context(relay()), status=status, headers=headers)

    raw = b"".join(relay())
    kind = None
    lowered = content_type.lower()
    if "html" in lowered:
        kind = "html"
    elif "javascript" in lowered or "ecmascript" in lowered or lowered.strip().endswith("js"):
        kind = "js"
    elif "css" in lowered:
        kind = "css"
    if kind and raw:
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            pass
        else:
            raw = _rewrite_local_models_body(text, kind).encode("utf-8")
            headers["Content-Length"] = str(len(raw))
    return Response(raw, status=status, headers=headers)


@app.get("/api/info")
def info():
    import torch
    import transformers
    from airllm.auto_model import ARCH_OVERRIDES

    try:
        version = importlib.metadata.version("airllm")
    except Exception:  # noqa: BLE001
        version = "unknown"
    try:
        bnb_version = importlib.metadata.version("bitsandbytes")
    except Exception:  # noqa: BLE001
        bnb_version = None
    cli = discover_llama_cli()
    cli_version = None
    if cli:
        try:
            out = subprocess.run([str(cli), "--version"], capture_output=True, text=True, timeout=20)
            cli_version = (out.stdout.strip() or out.stderr.strip()).splitlines()[0]
        except Exception:  # noqa: BLE001
            cli_version = "unknown"
    return jsonify({
        "repo": str(REPO),
        "python": sys.version.split()[0],
        "python_exe": sys.executable,
        "torch": torch.__version__,
        "cuda_available": torch.cuda.is_available(),
        "transformers": transformers.__version__,
        "airllm": version,
        "bitsandbytes": bnb_version,
        "cpu_dequant_supported": bnb_version is not None,
        "llama_cli": str(cli) if cli else None,
        "llama_build": _build_number(cli) if cli else None,
        "llama_version": cli_version,
        "gguf_models": discover_gguf(),
        "wsl": wsl_info(),
        "colibri": {
            "repo": str(COLIBRI_REPO),
            "version": colibri_version(),
            "launcher": str(colibri_launcher()),
            "commands": colibri_catalog(),
        },
        "loop9b": {
            "repo": str(LOOP9B_REPO),
            "commands": LOOP9B_COMMANDS,
            "docs": list(LOOP9B_DOCS),
        },
        "arch_overrides": ARCH_OVERRIDES,
        "scripts": SCRIPTS,
        "server_port": int(os.environ.get("AIRLLM_UI_PORT", 8770)),
    })


@app.post("/api/job/infer")
def api_infer():
    cfg = request.get_json(force=True) or {}
    job = start_job("infer", f"Inference: {cfg.get('model', '')[:60]}", lambda j: run_inference(j, cfg))
    return jsonify({"id": job.id})


@app.post("/api/job/checkpoint")
def api_checkpoint():
    cfg = request.get_json(force=True) or {}
    job = start_job("checkpoint", f"Checkpoint: {cfg.get('action', '')}", lambda j: run_checkpoint(j, cfg))
    return jsonify({"id": job.id})


@app.post("/api/job/script")
def api_script():
    cfg = request.get_json(force=True) or {}
    label = SCRIPTS.get(cfg.get("script"), {}).get("label", "script")
    suffix = " --help" if cfg.get("help_only") else ""
    job = start_job("script", label + suffix, lambda j: run_script(j, cfg))
    return jsonify({"id": job.id})


@app.post("/api/job/gguf")
def api_gguf():
    cfg = request.get_json(force=True) or {}
    name = Path(cfg.get("gguf_model") or "GGUF").name
    job = start_job("gguf", f"GGUF: {name}", lambda j: run_gguf(j, cfg))
    return jsonify({"id": job.id})


@app.post("/api/job/llama-update")
def api_llama_update():
    cfg = request.get_json(force=True) or {}
    job = start_job("llama-update", "Update llama.cpp to latest", lambda j: run_llama_update(j, cfg))
    return jsonify({"id": job.id})


@app.post("/api/job/loop9b")
def api_loop9b():
    cfg = request.get_json(force=True) or {}
    label = LOOP9B_COMMANDS.get(cfg.get("command"), {}).get("label", "loop9b command")
    job = start_job("loop9b", label, lambda j: run_loop9b(j, cfg))
    return jsonify({"id": job.id})


@app.get("/api/loop9b/doc")
def api_loop9b_doc():
    name = request.args.get("name", "README.md")
    rel = LOOP9B_DOCS.get(name)
    if not rel:
        return jsonify({"error": "unknown doc"}), 404
    path = LOOP9B_REPO / rel
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        return jsonify({"error": str(exc)}), 404
    return jsonify({"name": name, "text": text})


@app.get("/api/services")
def api_services():
    with SERVICES_LOCK:
        services = [s.public() for s in SERVICES.values()]
    return jsonify(sorted(services, key=lambda s: s["started"], reverse=True))


@app.post("/api/services/start")
def api_service_start():
    cfg = request.get_json(force=True) or {}
    kind = cfg.get("kind")
    if kind not in ("colibri", "llama", "sensenova"):
        return jsonify({"error": "kind must be colibri, llama or sensenova"}), 400
    try:
        service = start_service(kind, cfg)
    except Exception as exc:  # noqa: BLE001
        return jsonify({"error": f"{type(exc).__name__}: {exc}"}), 400
    return jsonify(service.public())


@app.get("/api/services/<sid>")
def api_service_get(sid):
    service = SERVICES.get(sid)
    if not service:
        return jsonify({"error": "unknown service"}), 404
    return jsonify(service.public())


@app.post("/api/services/<sid>/stop")
def api_service_stop(sid):
    try:
        service = stop_service(sid)
    except KeyError:
        return jsonify({"error": "unknown service"}), 404
    return jsonify(service.public())


@app.delete("/api/services/<sid>")
def api_service_remove(sid):
    try:
        stop_service(sid, remove=True)
    except KeyError:
        return jsonify({"error": "unknown service"}), 404
    return jsonify({"ok": True})


@app.get("/api/services/<sid>/models")
def api_service_models(sid):
    try:
        return jsonify(_service_request(sid, "/v1/models", timeout=20))
    except (KeyError, RuntimeError) as exc:
        return jsonify({"error": str(exc)}), 400


@app.post("/api/job/service-chat")
def api_service_chat():
    cfg = request.get_json(force=True) or {}
    sid = cfg.get("sid", "")

    def run(job):
        return service_chat(sid, cfg, log=job.log)

    job = start_job("service-chat", "Server chat", run)
    return jsonify({"id": job.id})


@app.post("/api/job/colibri")
def api_colibri():
    cfg = request.get_json(force=True) or {}
    sub = cfg.get("subcommand") or "command"
    suffix = " --help" if cfg.get("help_only") else ""
    job = start_job("colibri", f"colibri {sub}{suffix}", lambda j: run_colibri(j, cfg))
    return jsonify({"id": job.id})


@app.get("/api/job/<job_id>")
def api_job(job_id):
    job = JOBS.get(job_id)
    if not job:
        return jsonify({"error": "unknown job"}), 404
    return jsonify(job.public())


@app.get("/api/jobs")
def api_jobs():
    with JOBS_LOCK:
        jobs = [j.public() for j in sorted(JOBS.values(), key=lambda x: x.started or 0, reverse=True)]
    return jsonify(jobs[:MAX_JOBS])


@app.post("/api/job/<job_id>/stop")
def api_stop(job_id):
    job = JOBS.get(job_id)
    if not job:
        return jsonify({"error": "unknown job"}), 404
    if job.proc and job.proc.poll() is None:
        job.proc.terminate()
        job.log("[stopped by user]")
        return jsonify({"ok": True, "stopped": "process"})
    # In-process jobs: best effort, cooperative checks are not available inside library calls.
    return jsonify({"ok": True, "stopped": "requested (in-process job cannot be force-killed)"})


if __name__ == "__main__":
    import atexit

    @atexit.register
    def _shutdown_services():
        for service in list(SERVICES.values()):
            try:
                stop_service(service.id)
            except Exception:  # noqa: BLE001
                pass

    port = int(os.environ.get("AIRLLM_UI_PORT", 8770))
    print("AirLLM Control Panel -> http://127.0.0.1:%d" % port)
    print("Repo: %s" % REPO)
    app.run(host="127.0.0.1", port=port, debug=False, threaded=True)
