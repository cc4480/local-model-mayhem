# AirLLM Control Panel

A local web interface for the AirLLM repository. It exposes the library's real
constructor/generation options, checkpoint utilities, and the repo's runnable scripts.

## Start

Double-click `launch_interface.bat`, or from the repo root:

```
.venv\Scripts\python.exe -u interface\server.py
```

Open <http://127.0.0.1:8770>. The server binds to loopback only. Port 8765 is
deliberately left free for the AlterEgo bridge used by the Local Models app.

## Engines

- **AirLLM** — HF checkpoints with layer streaming. `compression='4bit'/'8bit'` shards now
  quantize *and* dequantize on CPU (bitsandbytes >= 0.50), so quantized HF shards are usable
  without a GPU. Use Checkpoint tools to create them, then select the same compression in
  Inference.
- **llama.cpp / GGUF** — uses the newest Windows CPU prebuilt (currently b12810, installed under
  `Desktop\LLAMA.CPPUPGRADE_ALL\implementation\vendor\llama-b12810`). Discovers GGUFs on this
  machine and exposes llama-cli's real flags (`-t`, `-tb`, `-c`, `-n`, `-ngl`, `--temp`,
  `--top-k`, `--top-p`, `--repeat-penalty`, `-ctk/-ctv`, `-sys`, extra args). Jobs run with
  `-st --log-disable` and exit when generation finishes. The Reference tab has an
  **Update llama.cpp to latest release** button that fetches the newest CPU build from GitHub.

## Tabs

- **Inference** — engine selector. AirLLM exposes every `AirLLMBaseModel` constructor option and
  generation control; GGUF exposes llama-cli's CPU-relevant flags and auto-discovered models.
- **Checkpoint tools** — Hugging Face `snapshot_download`, `check_space`, and
  `split_and_save_layers`, including custom `layer_names` JSON and `delete_original`.
- **Scripts & commands** — launches the repo's training/eval scripts with their
  real flags, an "extra arguments" box for any remaining flags, and a
  "Show all options (--help)" button for full flag discovery.
- **Colibri (coli)** — all 22 `coli` subcommands with their flags generated from each command's
  actual `--help` output, plus positional/extra args and an options viewer. Runs against the local
  clone at `C:\Users\One\colibri` via the repo's `c/coli` launcher.
- **Servers** — persistent `coli serve`, `llama-server`, or the WSL patched SenseNova-Loop-9B build,
  with log tails, Start/Stop/Remove, `/v1/models` discovery, and a multi-turn chat composer that
  keeps conversation history and calls `/v1/chat/completions` through a background job.
- **Loop9B turbo** — the private `cc4480/loop9b-turbo` repo's build/bench/verify scripts and docs,
  with real env vars and positionals, for SenseNova Loop-9B on CPU llama.cpp.
- **Reference** — detected environment, architecture overrides, quick start, limits.

Jobs run in background threads/subprocesses with live logs in the bottom console.
Results appear in the result pane. Stop works for subprocess jobs; in-process
library calls cannot be force-killed safely.

## Notes

- No CUDA GPU here: llama.cpp flash-attn/CUDA offload stays off, but GGUF Q4_K_M works on CPU,
  and AirLLM's 4bit/8bit shards now quantize/dequantize on CPU.
- `loop9b-turbo` is a private repo; clone it with `gh repo clone cc4480/loop9b-turbo` (a plain
  unauthenticated HTTPS fetch returns 404).
- The patched SenseNova build is in WSL at `~/src/loop9b-work/master/build/bin`; `test-llama-archs -a
  sensenova_loop` passes. No SenseNova model weights are on this machine — only config, tokenizer and
  model code in the HF cache — so the SenseNova server needs a GGUF path supplied by the user.
- The Colibri flag catalog is a snapshot in `colibri_commands.json`, generated from `c/coli --help`
  output. If the repo is updated, regenerate it by parsing each subcommand's help.
- HF tokens are passed only to the job that needs them and are not persisted.
- Logs/results live in server memory and disappear when the server restarts.
