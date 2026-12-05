# Local Model Mayhem

Consolidated codebase for a local, CPU-first LLM control panel and its React/Node shell.

> Model weights, llama.cpp binaries, Colibri and the private loop9b-turbo repo are
> **external dependencies** and are intentionally not bundled here.

## Layout

- `airllm/`
  - `interface/` — Flask control panel bound to `127.0.0.1:8770`
    - `server.py` — jobs, services, model catalog, API routes
    - `service_health.py` — readiness polling, GGUF validation, exit reporting
    - `model_manager.py` — local file scan, Ollama, Hugging Face downloads
    - `static/app.js`, `static/style.css`, `templates/index.html` — panel UI
    - `tests/test_readiness.py` — regression test for the 503-loading race
  - `air_llm/airllm/` — AirLLM library, including `cpu_quant.py` CPU guard
- `local-models-app/`
  - React/Node shell bound to `127.0.0.1:3210`
  - `server.mjs`, `App.tsx`, `App.module.css`, `global.css`
  - `settings.json` — engine/model/bridge configuration (machine-specific paths)

- `pc-mcp-bridge/`
  - `pc-agent/` — AlterEgo PC bridge source (loopback `127.0.0.1:8765`)
  - `bridge/` — bridge demo/tool helpers
  - `start-loopback.bat` — starts the bridge on loopback
- `local-models-app/mcpn-proxy.mjs` — local MCP3 proxy on `127.0.0.1:8090`, forwards tools/list + tools/call to the bridge
- `llamachat/` — Spark-X2.6-4B on `llama-server` with its Llama Chat web UI; every AlterEgo
  tool through codemode (one `execute` tool), the codemode primer baked into the chat template,
  launchers/services for the desktop (read-only) and a test VM, and the speed benchmarks
  ([llamachat/README.md](llamachat/README.md))

## Ports

| Port | What |
|---|---|
| 8770 | Flask AirLLM Control Panel |
| 3210 | React/Node Local Models app |
| 8080 | React app's llama.cpp engine |
| 8090 | mcpn-proxy (MCP3 JSON-RPC) |
| 8765 | AlterEgo PC bridge (loopback) |
| 8767 | llamachat: AlterEgo Linux bridge behind codemode (loopback; full access on the desktop) |
| 8081 | llamachat: llama-server + Llama Chat on the desktop (8080 is SearXNG there) |
| 8880 | Example Flask Serve manager service |

## Quick start

```bash
# Python side (use a venv with these installed)
python -m pip install flask torch transformers accelerate peft bitsandbytes einops huggingface_hub

cd airllm
python interface/server.py        # http://127.0.0.1:8770

# Node side (separate terminal)
cd local-models-app
npm install
npm run build
node server.mjs                   # http://127.0.0.1:3210
```

Or on Windows: `scripts\start-all.bat`.

## MCP / PC tools

The React app's `pc_*` tools route through:

`chat → local-models-app → mcpn-proxy (8090) → AlterEgo bridge (8765)`

Start both:

```bat
start "" pc-mcp-bridge\start-loopback.bat
start "" cmd /k "cd /d local-models-app && node mcpn-proxy.mjs"
```

The bridge reads/writes its bearer token at
`%APPDATA%\pc-mcp-bridge\session_token` (never committed). `mcpn-proxy.mjs`
reads that file at runtime and forwards JSON-RPC `tools/list` / `tools/call`.

If the bridge or proxy is already running, the MCP tab shows `UP` and the
five enabled PC tools. `Start` / `Restart` / `Stop` controls use the commands
saved in `local-models-app/settings.json` (`mcpBridgeCmd`, `mcpProxyCmd`).

## External dependencies

- GGUF models (e.g. `Desktop\LLAMA.CPPUPGRADE_ALL\models\qwen2.5-0.5b-instruct-q4_k_m.gguf`)
- llama.cpp Windows prebuilt (`llama-server.exe` / `llama-cli.exe`)
- Colibri clone at `C:\Users\One\colibri`
- Private `cc4480/loop9b-turbo` clone for the Loop9B tab

Update paths in `local-models-app/settings.json` and the Serve manager form to match your machine.

## Tests

```bash
cd airllm/interface
python tests/test_readiness.py
```

Expected: `PASS: service_chat waited for readiness and got an answer`.

## Notes

- CPU-only inference is expected on this host; bitsandbytes 0.50+ provides CPU 4bit/8bit dequant.
- The 7B Q4_K_M GGUF previously configured here was corrupt; use the 0.5B Q4_K_M model until replaced.
- No secrets or API keys are stored in this repository.
