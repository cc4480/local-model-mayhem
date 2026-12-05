# llamachat — Spark-X2.6 + Llama Chat + codemode + AlterEgo

A local, CPU-only tool-calling setup: the **Spark-X2.6-4B** model on llama.cpp's
`llama-server`, used from its built-in **Llama Chat** web UI, with every
**AlterEgo** PC tool reachable through a **codemode** gateway (one `execute` tool
that runs JavaScript instead of 109 separate tool definitions).

Built and measured on a dedicated test VM: Debian 13, 6 cores / 12 vCPUs (Xeon,
AVX-512), 70 GB RAM, no GPU, XFCE desktop over remote desktop.

```
Llama Chat (browser, 127.0.0.1:8080)
  └─ llama-server :8080  Spark-X2.6-4B-Q4_K_M, codemode primer baked into the chat template
       └─ codemode gateway (stdio child, --mcp-servers-config)   search / describe / execute
            └─ AlterEgo bridge :8767 (alterego-pc-agent, Linux provider)   109 PC tools
```

| Port | What |
|---|---|
| 8080 | llama-server: model + Llama Chat UI + server-side MCP tools (loopback only) |
| 8767 | AlterEgo bridge, Linux provider, don't-ask mode (loopback, bearer token) |
| 8766 | AlterEgo bridge, mock provider (optional, for safe tests) |

## Files

| File | What |
|---|---|
| `run-spark.sh` | Starts llama-server with the tuned flags (`-c 156000 -t 8 -tb 8 -fa on -np 1`), the primer template, codemode and the UI defaults |
| `run-alterego-linux.sh` | AlterEgo bridge on the real machine, **no approval prompts**: test machines only |
| `run-alterego-mock.sh` | AlterEgo bridge with the in-memory mock provider |
| `codemode-primer.md` | What code mode is, the rules, and worked examples: the model's "quick training" |
| `skills/cap-alterego.md` | Per-app notes in the super-anything `cap-*` format: what works on this machine and shell recipes for what doesn't |
| `build-template.py` | Bakes primer + app notes into the model's chat template (`spark-chat-template.jinja`) |
| `llama_alterego.py`, `chat.sh` | Terminal chat with the same tools (`--target codemode`, `real`, or `mock`) |
| `test_tools.py` | Plain tool-calling test with three local tools (weather, calculator, time) |
| `config/` | Examples for `mcp-servers.json`, codemode `upstreams.json`, `ui-config.json` |
| `systemd/` | User services that start the bridge and llama-server at login and restart them on crashes |
| `bench/` | Repeatable benchmarks: `spec_bench.py`, `bench_config.sh`, `ui_sim.py`, `read_speed.py` |

## External dependencies (not bundled)

- llama.cpp release **b12921** (`llama-b12921-bin-ubuntu-x64.tar.gz`) unpacked as `llama-b12921/`
- Model: `Spark-X2.6-4B-Q4_K_M.gguf` from Hugging Face `XHToken/Spark-X2.6-4B-GGUF`
- AlterEgo Linux bridge: the private `cc4480/alterego-pc-agent` repo, with a `.venv` holding
  `mcp>=2 uvicorn mss psutil websocket-client Pillow`
- codemode gateway: from the private `cc4480/super-anything` repo
  (`.mcp-cli-bridge/codemode/`: `server.js`, `core.mjs`, `scope.mjs`, `package.json`,
  `node_modules/`, `engagements/README.md`), copied to `./codemode/`
- Node.js 20+ and Python 3.11+

## Setup (on the test machine, in `~/spark-test`)

1. Put this folder's files in `~/spark-test`, plus `llama-b12921/`, the model, `alterego-pc-agent/` and `codemode/`.
2. Bridge venv. Without `python3-venv` or sudo, borrow another venv's pip:
   `python3 -m venv --without-pip alterego-pc-agent/.venv && OTHER/venv/bin/python -m pip --python alterego-pc-agent/.venv/bin/python install "mcp>=2.0" uvicorn mss psutil websocket-client Pillow`
3. Start the bridge (`./run-alterego-linux.sh &`), read the pairing code from its output, then pair:
   `curl -s -X POST http://127.0.0.1:8767/pair -d '{"code":"123456"}'`. Save the token as
   `alterego-run-linux/client_token` (mode 600).
4. codemode: write `codemode/upstreams.json` from `config/upstreams.example.json` with that token (mode 600).
   Write `mcp-servers.json` from `config/mcp-servers.example.json` and copy `config/ui-config.json`.
5. Build the tool catalog once: `./chat.sh -p "hi"`.
6. Build the primer template. Start the model once with its own template
   (`./llama-b12921/llama-server -m Spark-X2.6-4B-Q4_K_M.gguf --jinja --port 8080 &`), run
   `alterego-pc-agent/.venv/bin/python build-template.py`, then stop that server.
7. Auto-start: copy `systemd/*.service` to `~/.config/systemd/user/`, then
   `systemctl --user daemon-reload && systemctl --user enable --now spark-alterego spark-llama`.
8. Open **http://127.0.0.1:8080** on that machine. Turn thinking off with the lightbulb button.

**Changing what the model knows:** edit `codemode-primer.md` or `skills/cap-alterego.md`, then run
`build-template.py` and `systemctl --user restart spark-llama`.

## Why the primer lives in the chat template

Llama Chat keeps its own settings in the browser. `--ui-config-file` only sets *defaults*, so a
browser that was used before keeps its saved (often empty) system message, and the model gets the
tools without any instructions. Baking the primer into the template's default system prompt makes
every client get it. A system message typed in the UI is added after it.

## What we measured

**Primer effect** (same question: *"What OS and hostname is this, and which windows are open?"*)

| Primer | Result |
|---|---|
| none | 6 tool rounds, could not list windows |
| long custom primer | 1 program, 74 s |
| codemode style + worked examples | 1 program, 62 s; date/time 18 s, disk+OS 21 s, biggest file 16 s |

**Threads** (llama-bench, idle VM, tok/s writing). Under load, 12 threads swung between ~2 and ~18;
8 stayed steady:

| Threads | idle, fa on | with 2 busy cores |
|---|---|---|
| 6 | 13.5 | 10.4 |
| **8** | 14.2 | **12.0** |
| 12 | 15.7 | 9.8 ± 7.9 |

Prompt reading with `-tb 12` under desktop load took ~4 s for any small read (18 tokens: 7.7 s).
With `-tb 8`: 0.56 s.

**Tool-calling benchmark** (`bench/spec_bench.py`: 4 questions, temperature 0, 8 tool rounds total)

| Setup | Writing | Total | Notes |
|---|---|---|---|
| **Q4_K_M (HF), -t 8 -tb 8** | 9.9 tok/s | **138 s** | kept |
| + n-gram speculation (simple 4→16) | 8.4 | 152 s | 28% drafts accepted: slower on CPU |
| + n-gram speculation (cache) | 8.3 | 152 s | 34% accepted: slower |
| Q4_0 (from full precision) | 11.0 | 135 s | one wrong answer ("80 GB") |
| IQ4_NL (from full precision) | 10.5 | 137 s | correct, ~1% faster overall |

On this CPU the model writes at ~10–13 tok/s and reads at ~50–70 tok/s whatever the file; most of
a turn is reading. The next real step up is a GPU.

## Known limits on an XFCE machine

- AlterEgo's window, screenshot, clipboard and input tools need KDE (KWin, Spectacle, ydotool).
  The app notes teach the model `xprop`, `xfce4-screenshooter` and `xdg-open` instead.
- No mouse/keyboard control without the `input` group + `ydotoold` setup (needs sudo).
- codemode's scope gate refuses web tools (`web_fetch`, `browser_*`, …) unless an engagement file allows them.
- Llama Chat stops an agent run after `agenticMaxTurns` (10) rounds; raise it in Settings for long tasks.
- With MCP tools enabled, llama-server only accepts same-origin browser requests: use port 8080 directly, not a proxy.
