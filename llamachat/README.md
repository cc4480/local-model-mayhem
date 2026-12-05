# llamachat — Spark-X2.6 + Llama Chat + codemode + AlterEgo

A local, CPU-only tool-calling setup: the **Spark-X2.6-4B** model on llama.cpp's
`llama-server`, used from its built-in **Llama Chat** web UI. Every tool goes through
**codemode**: the model gets exactly **one** tool, `codemode_execute`, and writes a short
JavaScript program in which every **AlterEgo** PC tool is a function
(`await alterego.list_windows({})`), with `codemode.search` / `codemode.describe` for discovery.

```
Llama Chat (browser, 127.0.0.1:$SPARK_PORT)
  └─ llama-server   Spark-X2.6-4B-Q4_K_M, codemode primer baked into the chat template
       └─ codemode-expose.mjs        shows only `execute` to the client
            └─ codemode gateway       search / describe / call inside the program, scope gate per call
                 └─ alterego-stdio.py    stdio relay (a local upstream, like super-anything's)
                      └─ AlterEgo bridge :8767 (alterego-pc-agent, Linux provider)   109 PC tools
```

Two machines have run it:

| | Desktop (current) | Test VM (retired) |
|---|---|---|
| Hardware | i5-7600, 4 cores, 15 GB RAM | Xeon, 6 cores / 12 vCPUs, 70 GB RAM |
| Desktop | KDE Plasma (Wayland) | XFCE over xrdp |
| AlterEgo | **full access, no gates** (see below) | no-prompt (`ALTEREGO_DONTASK=1`) |
| `spark.env` | port 8081, 32k context, `-t 3 -tb 3` | port 8080, 156k context, `-t 8 -tb 8` |
| App note | `skills/cap-alterego.md` (full access) | `skills/editions/cap-alterego.xfce-vm-dontask.md` |
| Web search | AlterEgo `web_search` → local SearXNG (`SEARXNG_URL`) | — |

## Files

| File | What |
|---|---|
| `start-llamachat.sh` / `stop-llamachat.sh` | One-click start (bridge, then llama-server + codemode, then opens Llama Chat) and stop |
| `install-launcher.sh` | Adds a **llamachat** start button to the app menu and the desktop (right-click: Stop llamachat) |
| `run-spark.sh` | llama-server with `-fa on -np 1`, the primer template, codemode and the UI defaults; port, context and threads from `spark.env` |
| `run-alterego-linux.sh` | AlterEgo bridge on 127.0.0.1:8767. **Read-only by default**; `ALTEREGO_DONTASK=1` allows every tool with no prompts (test machines only) |
| `run-alterego-mock.sh` | AlterEgo bridge with the in-memory mock provider (:8766) |
| `codemode-expose.mjs` | Filters the gateway's tools for the client: only `execute` by default (`CODEMODE_EXPOSE`) |
| `alterego-stdio.py` | stdio ↔ HTTP relay that attaches the bridge to codemode as a local upstream (standard library only) |
| `codemode-primer.md` | What code mode is, the rules ("everything goes through execute"), and worked examples |
| `skills/cap-alterego.md` | App note in the super-anything `cap-*` format for this machine (full access); `skills/editions/` has the read-only and VM ones |
| `build-template.py` | Bakes primer + app notes into the model's chat template (`spark-chat-template.jinja`) |
| `llama_alterego.py`, `chat.sh` | Terminal chat, codemode by default (`--target real` / `mock` for raw bridge tools) |
| `test_tools.py` | Plain tool-calling test with three local tools (weather, calculator, time) |
| `config/` | Examples: `spark.env`, `mcp-servers.json`, codemode `upstreams.json`, `ui-config.json` |
| `systemd/` | User services that start the bridge and llama-server at login and restart them on crashes |
| `bench/` | Repeatable benchmarks: `spec_bench.py`, `bench_config.sh`, `ui_sim.py`, `read_speed.py` |

## External dependencies (not bundled)

- llama.cpp release **b12921** (`llama-b12921-bin-ubuntu-x64.tar.gz`) unpacked as `llama-b12921/`
- Model: `Spark-X2.6-4B-Q4_K_M.gguf` from Hugging Face `XHToken/Spark-X2.6-4B-GGUF`
- AlterEgo Linux bridge: the private `cc4480/alterego-pc-agent` repo, with a `.venv` holding
  `mcp>=2 uvicorn mss psutil websocket-client Pillow`
- codemode gateway: from the private `cc4480/super-anything` repo
  (`.mcp-cli-bridge/codemode/`: `server.js`, `core.mjs`, `scope.mjs`, `package.json`,
  `node_modules/`, `engagements/README.md`), copied to `./codemode/`. Use a **separate copy** with
  its own `upstreams.json`: super-anything's own config attaches AlterEgo with full access.
- Node.js 20+ and Python 3.11+

## Setup (in `~/spark-test`)

1. Put this folder's files in `~/spark-test`, plus `llama-b12921/`, the model, `alterego-pc-agent/`
   and `codemode/`. Copy `config/spark.env.example` to `spark.env` and pick the machine's values
   (port must be free; use fewer threads than physical cores).
2. Bridge venv. Without `python3-venv` or sudo, borrow another venv's pip:
   `python3 -m venv --without-pip alterego-pc-agent/.venv && OTHER/venv/bin/python -m pip --python alterego-pc-agent/.venv/bin/python install "mcp>=2.0" uvicorn mss psutil websocket-client Pillow`
3. Start the bridge (`./run-alterego-linux.sh &`), read the pairing code from its output, then pair:
   `curl -s -X POST http://127.0.0.1:8767/pair -d '{"code":"123456"}'`. Save the token as
   `alterego-run-linux/client_token` (mode 600).
4. codemode: write `codemode/upstreams.json` from `config/upstreams.example.json` and
   `mcp-servers.json` from `config/mcp-servers.example.json` (real paths and `node` path), and
   copy `config/ui-config.json`. Build the catalog once: `./chat.sh -p "hi"` (or call the gateway's `refresh`).
5. Primer template: start the model once with its own template
   (`./llama-b12921/llama-server -m Spark-X2.6-4B-Q4_K_M.gguf --jinja --port $SPARK_PORT &`), run
   `LLAMA_BASE=http://127.0.0.1:$SPARK_PORT alterego-pc-agent/.venv/bin/python build-template.py`, stop that server.
6. Start button: `./install-launcher.sh` adds **llamachat** to the app menu and the desktop. Clicking it
   runs `start-llamachat.sh` (bridge, llama-server + codemode, waits until ready, opens the browser);
   right-click → **Stop llamachat** stops both. Or start at login with the `systemd/` units instead.
7. Open **http://127.0.0.1:$SPARK_PORT**. Turn thinking off with the lightbulb button. In the
   **+ → Tools** menu, switch off Llama Chat's built-in browser tools so `codemode_execute` is the
   only tool (the server cannot turn those off; the choice is saved in the browser).

**Changing what the model knows:** edit `codemode-primer.md` or `skills/cap-alterego.md`, then run
`build-template.py` and restart llama-server.

## No gates: full access

On the desktop every gate between the model and a tool call is off (`config/spark.env.example`):

| Gate | Switch |
|---|---|
| AlterEgo approval prompts | `ALTEREGO_DONTASK=1` |
| AlterEgo file tools limited to `$HOME` | `PC_BRIDGE_PROFILE_ROOT=/` |
| AlterEgo `web_fetch` refusing private/loopback addresses | `PC_BRIDGE_FETCH_ANY=1`, a local 2-line patch in `alterego-pc-agent/seams/providers/windows/webfetch.py` (`_is_public_ip` returns True when it is set) |
| codemode's per-call scope gate (engagements) | `CODEMODE_SCOPE=off`, a local 1-line patch at the top of `checkScope` in `codemode/scope.mjs` (return allow when it is set) |
| codemode program / call time limit (60 s) | `CODEMODE_EXEC_TIMEOUT_MS` / `CODEMODE_CALL_TIMEOUT_MS` = 600000 |
| Llama Chat agent rounds (my old default 10) | `ui-config.json` `agenticMaxTurns: 100` |

Not gates, and kept: the bridge's bearer token (auth), and `codemode-expose.mjs`, which keeps
`codemode_execute` the one tool (every AlterEgo tool is reachable inside it). Leave `ALTEREGO_DONTASK`
and the switches out of `spark.env` for a read-only setup, and use `skills/editions/cap-alterego.kde-readonly.md`.

## Why it is wired this way

- **Primer in the chat template:** Llama Chat keeps its own settings in the browser, and
  `--ui-config-file` only sets defaults, so a browser used before keeps its saved (often empty)
  system message. Baking the primer into the template's default system prompt reaches every client.
- **Only `execute` exposed:** with all five gateway tools visible, the model called `search` as its
  own step, then a tool that fails on that desktop, then the shell recipe (4 rounds, 213 s). With
  one tool it does discovery and calls inside one program.
- **stdio relay instead of an HTTP upstream:** codemode requires a scope engagement before it dials
  any HTTP upstream (it treats them as remote). The bridge is local, so it is attached the way
  super-anything attaches alterego: as a stdio process. The per-call scope gate still applies.

## What we measured

**Primer effect** (test VM; same question: *"What OS and hostname is this, and which windows are open?"*)

| Primer | Result |
|---|---|
| none | 6 tool rounds, could not list windows |
| long custom primer | 1 program, 74 s |
| codemode style + worked examples | 1 program, 62 s; date/time 18 s, disk+OS 21 s, biggest file 16 s |

**Threads on the test VM** (llama-bench, tok/s writing). Under load, 12 threads swung between
~2 and ~18; 8 stayed steady:

| Threads | idle, fa on | with 2 busy cores |
|---|---|---|
| 6 | 13.5 | 10.4 |
| **8** | 14.2 | **12.0** |
| 12 | 15.7 | 9.8 ± 7.9 |

Prompt reading with `-tb 12` under desktop load took ~4 s for any small read (18 tokens: 7.7 s).
With `-tb 8`: 0.56 s.

**Threads on the 4-core desktop** (llama-bench with the desktop running, fa on)

| Threads | Reading | Writing |
|---|---|---|
| 2 | 23.8 | 7.6 |
| **3** | 34.0 | **8.7** |
| 4 | 42.7 ± 2.6 | 9.0 |

**Tool-calling benchmark on the test VM** (`bench/spec_bench.py`: 4 questions, temperature 0)

| Setup | Writing | Total | Notes |
|---|---|---|---|
| **Q4_K_M (HF), -t 8 -tb 8** | 9.9 tok/s | **138 s** | kept |
| + n-gram speculation (simple 4→16) | 8.4 | 152 s | 28% drafts accepted: slower on CPU |
| + n-gram speculation (cache) | 8.3 | 152 s | 34% accepted: slower |
| Q4_0 (from full precision) | 11.0 | 135 s | one wrong answer ("80 GB") |
| IQ4_NL (from full precision) | 10.5 | 137 s | correct, ~1% faster overall |

On a CPU the model writes at ~9–13 tok/s and reads at ~35–70 tok/s whatever the file; most of a
turn is reading. The next real step up is a GPU.

## Known limits

- Mouse and keyboard tools need `ydotoold` (the `input` group plus a running daemon, which needs sudo once).
- `screenshot` returns a large base64 PNG the model cannot see; the app note has it save files with Spectacle instead. XFCE: window, screenshot, clipboard and input
  tools need KDE; the VM app note teaches `xprop`, `xfce4-screenshooter` and `xdg-open` instead.
- Llama Chat stops an agent run after `agenticMaxTurns` rounds (100 here); a browser that saved its own value keeps it.
- llama-server's own MCP call time limit is built in (not configurable in b12921).
- With MCP tools enabled, llama-server only accepts same-origin browser requests: open its own port, not a proxy.
