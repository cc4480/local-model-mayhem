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
| `doctor.sh` | Health check for every part (settings, files, bridge, model server, primer in the template, codemode catalog, SearXNG, desktop button, disk). `--deep` also sends one question through codemode → AlterEgo |
| `install-launcher.sh`, `check-llamachat.sh` | Adds a **llamachat** start button to the app menu and the desktop (right-click: Check llamachat, Stop llamachat) |
| `run-spark.sh` | llama-server with `-fa on -np 1`, the primer template, codemode and the UI defaults; port, context, threads, llama.cpp build (`SPARK_BIN`) and DSpark drafter (`SPARK_DRAFT`) from `spark.env` |
| `run-alterego-linux.sh` | AlterEgo bridge on 127.0.0.1:8767. **Read-only by default**; `ALTEREGO_DONTASK=1` allows every tool with no prompts (test machines only) |
| `run-alterego-mock.sh` | AlterEgo bridge with the in-memory mock provider (:8766) |
| `codemode-expose.mjs` | Filters the gateway's tools for the client: `execute` and `search` (`CODEMODE_EXPOSE`); every other gateway tool is hidden and calls to it are refused |
| `alterego-stdio.py` | stdio ↔ HTTP relay that attaches the bridge to codemode as a local upstream (standard library only) |
| `codemode-primer.md` | What code mode is, the two tools (`execute`, `search`), the rules, and worked examples |
| `skills/cap-alterego.md` | App note in the super-anything `cap-*` format for this machine (full access); `skills/editions/` has the read-only and VM ones |
| `build-template.py` | Bakes primer + app notes into the model's chat template (`spark-chat-template.jinja`) |
| `warm-primer.py` | Keeps the primer prefill in `slots/` and restores it on start: the first question drops from ~65 s to ~5 s (`--status`, `--create`, `--restore`) |
| `llama_alterego.py`, `chat.sh` | Terminal chat, codemode by default (`--target real` / `mock` for raw bridge tools) |
| `test_tools.py` | Plain tool-calling test with three local tools (weather, calculator, time) |
| `sparkenv.py` | The one place that reads `spark.env` for the Python tools: the port (`SPARK_PORT`; 8080 is SearXNG on the desktop) and any other setting |
| `config/` | Examples: `spark.env`, `mcp-servers.json`, codemode `upstreams.json`, `ui-config.json` |
| `preflight.sh` | Validates `spark.env`, the model, the build, the generated template and the JSON configs before anything starts (`--quiet` for the scripts) |
| `status.sh` | One screen: model, context, RSS, gateway tools, primer cache, logs, disk. `--json` for monitors; exit code 0 healthy, 1 down, 2 degraded |
| `upgrade.sh` / `uninstall.sh` | Move an install to the repository's code (keeping `spark.env`, the models and `slots/`) / undo the launcher |
| `Makefile`, `tests/`, `.github/workflows/ci.yml` | `make check`, `make test`: the exposure proxy, the slot cache and the settings, with no model and no bridge needed |
| `SECURITY.md`, `CHANGELOG.md`, `VERSION` | The threat model and its rules, what changed when, and the version `status.sh` prints |
| `systemd/` | Hardened user services that start the bridge and llama-server at login and restart them (`systemd/README.md`) |
| `logrotate/llamachat` | Log rotation for installs that run under systemd |
| `bench/` | Repeatable benchmarks: `spec_bench.py`, `bench_config.sh`, `ui_sim.py`, `read_speed.py`, `dspark_bench.py` (speculative decoding) |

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
   right-click → **Check llamachat** runs `doctor.sh` in a terminal, → **Stop llamachat** stops both.
   Or start at login with the `systemd/` units instead.
7. Open **http://127.0.0.1:$SPARK_PORT**. Turn thinking off with the lightbulb button. In the
   **+ → Tools** menu, switch off Llama Chat's built-in browser tools so `codemode_execute` is the
   only tool (the server cannot turn those off; the choice is saved in the browser).

   **If anything looks wrong, run `./doctor.sh`** (or right-click the button → Check llamachat).
   It prints PASS/WARN/FAIL per part and names the file to look at, e.g. `server.log` or
   `alterego-run-linux/server.log`. `./doctor.sh --deep` adds one question that has to travel the
   whole path: model → codemode → AlterEgo tool → answer (minutes on the 4-core desktop).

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
turn is reading. Writing is limited by memory bandwidth (dual-channel DDR4-2400 on the desktop:
~8–9 tok/s at best), so the software step up is DSpark below; past that it takes a GPU.

**Other model tried on the desktop:** Nanbeige4.2-3B (looped, 22 layers × 2) Q4_K_M writes at
2.9 tok/s (Spark: 6.6, both at 2048 tokens of context, `-t 3`) and took 1,498 s for the five
tool tests below against Spark's 500 s. Spark stays. The Nanbeige model, its side-by-side script
leg and its logs have been deleted from the desktop folder; fetch it from Hugging Face to repeat
that comparison.

## DSpark speculative decoding (desktop)

DSpark is a small block drafter trained for Spark: it guesses the next tokens, and Spark checks
a whole block in one pass. On a bandwidth-bound CPU that turns idle compute into speed. It is
**on** on the desktop.

**Build.** It needs llama.cpp PR [#31372](https://github.com/ggml-org/llama.cpp/pull/31372)
(not merged yet; tested at head `6474b0b`). No sudo needed, CMake and Ninja come from pip:

```bash
python3 -m venv .buildtools && .buildtools/bin/pip install cmake ninja
export PATH="$PWD/.buildtools/bin:$PATH"
git init llama-dspark/src && cd llama-dspark/src
git fetch --depth 1 https://github.com/ggml-org/llama.cpp pull/31372/head && git checkout FETCH_HEAD
cmake -S . -B ../build -G Ninja -DCMAKE_BUILD_TYPE=Release -DGGML_NATIVE=ON \
  -DLLAMA_CURL=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF
cmake --build ../build --target llama-server llama-bench -j 4     # ~3.5 min on 4 cores
```

**Drafter.** `dspark-Paretrix-Balanced.gguf` (435 MB) from Hugging Face
`Soulfate24/Spark-X2.6-4B-DSpark-Paretrix-GGUF`, in `drafters/`. The official
`XHToken` BF16 drafter does not load on this build (`tensor 'blk.0.attn_q_norm.weight' not found`).

**Turn it on** in `spark.env` (remove the three lines to go back to the b12921 release):

```
SPARK_BIN=./llama-dspark/build/bin/llama-server
SPARK_DRAFT=drafters/dspark-Paretrix-Balanced.gguf
SPARK_DRAFT_ARGS="--spec-draft-p-min 0.5 --spec-draft-n-max 4"
```

**Speed** (`bench/dspark_bench.py`: 5 fixed prompts, temperature 0, thinking off, same build,
`-t 3`; tok/s writing, drafts accepted)

| Setup | prose | code | json | codemode | math | Overall | Accepted |
|---|---|---|---|---|---|---|---|
| no drafter | 8.27 | 8.43 | 8.42 | 8.59 | 8.43 | 8.41 | — |
| Paretrix, default (n-max 4) | 5.94 | 10.68 | 9.76 | 11.39 | 12.42 | 9.23 | 58% |
| Paretrix lite (220 MB) | 5.80 | 10.63 | 9.45 | 8.99 | 12.96 | 8.95 | 47% |
| **Paretrix, p-min 0.5, n-max 4** | 6.94 | 11.40 | 10.66 | 11.75 | 12.16 | **9.98 (+19%)** | 80% |
| Paretrix, p-min 0.75, n-max 4 | 6.42 | 10.73 | 10.16 | 11.85 | 11.43 | 9.47 | 93% |
| Paretrix, p-min 0.75, n-max 6 | 5.64 | 10.12 | 9.40 | 10.85 | 10.94 | 8.61 | 90% |

Code, JSON and codemode programs (what tool calls are made of) get +27–37%. Free prose is
~17% slower: the drafter guesses wrong more often there, and each miss costs a verify pass.

**Tool tests** (`bench/ui_sim.py`, which runs the Llama Chat agent loop against the server; same five questions, seconds per answer)

| Question | before | DSpark |
|---|---|---|
| What time is it? | 126 | 68 |
| What windows are open? | 61 | 28 |
| How much free disk space? | 26 | 24 |
| Latest llama.cpp release (web search) | 156 | 99 (better answer) |
| Which files mention llama-server? | 131 | 535 (wrote a 633-token answer) |

Without the long-answer outlier: 369 s → 219 s (−41%). Per-turn writing speed 6.4–9.4 tok/s
against 5.3–6.1 before.

## More tokens per second (4-core desktop, measured 2026-12-05)

Where a turn goes, timed through the server with the real template baked in: a fresh question is
**~2.7k tokens of prompt** (1,337 primer + app note, ~150 tool schema, the rest question and
history) read at **~25 tok/s**, so **~108 s before the first token**, then ~130 tokens written at
3.5-9 tok/s. Prompt reading is 75-85% of the wait on this machine, so prompt length is the first
thing to attack, not writing speed.

| Knob (llama-bench and server A/B on the i5-7600) | Reading tok/s | Result |
|---|---|---|
| `-t 3` (shipped) | 26.1 | baseline |
| `-t 4`, desktop busy | 17.6 | **-33%**: nothing left for Chrome/KDE |
| `-t 2` | 20.9 | slower |
| `-t 4`, desktop idle (earlier build) | 42.7 | +25% over `-t 3` (34.0) |
| `-fa on` vs `off` | 25.9 / 25.9 | keep on (writing 5.9 vs 5.5) |
| `-ctk q8_0 -ctv q8_0` | **13.9** | **-45%**: quantised KV leaves the tiled FA path. Never. |
| `-ub 128 -b 512` | 25.4 | no change |
| `-tb 4` with `-t 3` | inside noise | not adopted |
| `-lm mlock` / `none` / `mmap` | 28.8 / 27.4 / 27.5 | no change (memlock is capped at 8 MB here) |
| `-nr` (skip repack kernels) | 27.5 (25.4 without) | same speed, **RSS 6750 -> 5313 MB**: shipped |

Two facts behind those numbers: the model plus 32k f16 KV plus the repack copies costs **6.75 GB**
of RAM on a 15 GB desktop (5.3 GB with `-nr`), and the install lives on a 7200 RPM HDD that the
desktop keeps ~3 GB swapped out. When RAM runs short, model pages are evicted and generation
drops instead of merely waiting, which is why `-nr` is on even though it changes no tok/s.

**Free wins, in order**

1. Shorten the prompt: every 500 tokens of primer or history is ~20 s on a fresh turn.
2. Keep the desktop light while chatting: Chrome plus the Electron apps measured **3.5-3.8 tok/s**
   writing against **8.4-9.2** on an idle desktop.
3. Stay at 3 threads; with everything closed, 4 threads read 42.7 vs 34.0 tok/s, so 4 is the
   setting for a quiet machine only.
4. Sweep `--spec-draft-p-min 0.3` and `--spec-draft-n-max 3` for DSpark (upstream reports ~+10%
   for a lower p-min on a related drafter; untested here).

**Past the CPU wall**

- The AVX2 kernels in this build are the end of the software road: PR #31372's head `6474b0b` is
  still current, and nothing merged since touches AVX2 GEMV/GEMM.
- A smaller model moves both numbers: LFM2.5-1.2B Q4_0 (0.7 GB) or Granite-4.1-3B Q4_0 (2.0 GB,
  the best published tool-calling at this size). Neither has been tried with this primer yet.
- A GPU is the 10x step. This box is a Dell OptiPlex 7050 (chassis type 3, SFF-class, 240 W PSU),
  so the fit is a **low-profile 75 W card** such as the RTX 3050 6 GB: ~9x writing and ~80x
  reading, i.e. a turn in seconds instead of two minutes. A mini-tower with a larger PSU could
  take an RTX 3060 12 GB instead.
- Not worth it here: the HD 630 iGPU (slower than the CPU), an i7-7700K (hyperthreading costs
  more than the extra clock on this workload), faster RAM (the Q270 chipset tops out at
  DDR4-2400), more RAM (only stops the swapping, adds no bandwidth).

## Best settings on this machine (measured 2026-12-05)

The wait is in the first prompt, not in the later ones. Measured on the live server:

| Moment | Prompt tokens read | Wall time |
|---|---|---|
| first question of a brand-new install (no saved slot) | 2,027 | ~65 s |
| first question after `start-llamachat.sh`, slot cache present | 12 | **~5.5 s** |
| any later turn in that chat | 1 new token | ~3 s |
| a brand-new chat (same primer) | ~18 new tokens | ~5.5 s |
| one 4,000-character tool result | +2,060 | +75 s |

llama-server keeps the KV cache of the prompt prefix, so the ~1,800-token system block
(primer + app note + tool schema) is read once per server start and reused afterwards, even by a
new conversation. Anything that edits that block (primer, chat template, tool list, thinking
settings) throws the cache away and the next question costs the full minute again.

### The configuration

- `SPARK_THREADS=3` / `SPARK_BATCH_THREADS=3`: a fourth thread reads 33% slower while the
  desktop is busy. With everything closed 4 threads win; 3 is the everyday setting.
- `-fa on` (in `run-spark.sh`): same prefill, faster writing. Never `-ctk/-ctv q8_0` on CPU
  (13.9 vs 25 tok/s).
- `SPARK_EXTRA_ARGS="-nr -ub 1024"`: `-nr` costs no speed and drops RSS 6.75 -> 5.31 GB on a
  15 GB box that swaps. `-ub 1024` is the prefill win: `llama-bench -p 1795 -t 3` reads 29.12
  tok/s instead of 25.87 (+13%; 28.01 at ub 2048, 27.87 at `-b 4096`), and the live server now
  prefills the primer at 32.5 tok/s. Writing speed is unchanged.
- `--slot-save-path slots` (in `run-spark.sh`): lets `warm-primer.py` keep the primer prefill on
  disk instead of re-reading it on every start. See below.
- DSpark drafter at `--spec-draft-p-min 0.5 --spec-draft-n-max 4`; the draft block is 7 tokens,
  so a larger n-max only adds verification work.
- Model: `Spark-X2.6-4B-Q4_K_M-lean.gguf` (2.51 GiB, uniform 4.5 bpw) instead of the 3.30 GiB
  original, which carried bf16 embeddings and q8_0 tensors. `llama-bench -t 3`: pp512 34.99
  (+3%) and tg64 9.72 (+12%); `doctor.sh --deep` still passes end to end. The original file is
  untouched: `echo Spark-X2.6-4B-Q4_K_M.gguf > spark-model` and restart to go back.
- `CODEMODE_MAX_RESULT_CHARS=6000` in `mcp-servers.json`. Every tool result is new prompt text
  at ~25-30 tok/s, so the old 65,536 cap could have cost ~10 minutes in a single turn.

### The primer slot cache

The ~2,000-token primer is identical on every start, so it is computed once and kept:

```bash
./warm-primer.py --status    # what is cached, and whether it still matches the primer
./warm-primer.py --create    # prefill the primer and save it (~65 s, one time)
./warm-primer.py --restore   # load it into the running server (0.1 s; start-llamachat.sh does this)
```

`start-llamachat.sh` restores the slot before the window opens, so the first question of the day
is an ordinary question: 2,034 tokens read became **12**, 78.5 s became **5.5 s**. If nothing is
cached yet it warms in the background while the browser opens.

The file is ~343 MB (the KV of those tokens, f16, plus the drafter state) under `slots/`, and the
cache key is the chat template plus the tool schemas — edit either and the old slot is reported
stale instead of quietly serving a wrong prefix. Only the slot for the current key is kept.

Restore once per server start. A second restore of the same file fails and leaves the slot empty,
which costs exactly the prefill this is meant to avoid.

### Habits that keep it fast

1. Leave `slots/primer-*.bin` in place. It is what makes a restart cheap; deleting it costs one
   ~65 s first question. Edit the primer or the tool list and `warm-primer.py --create` rebuilds it.
2. Keep tool output small: the primer now tells the model to return the answer or ten short
   items, and the codemode server truncates anything longer.
3. One chat per task. History is re-read at 25-30 tok/s on the first turn of a new chat only,
   but a huge history still has to fit and be summarised by the model.
4. Do not edit the primer or switch thinking settings mid-chat; do it before a restart.
5. With root rights, two system tweaks help on this box: `cpupower frequency-set -g performance`
   (the governor ships as `powersave`) and `vm.swappiness=10` (the install lives on a 7200 RPM
   HDD, so paging the model out hurts far more than dropping caches).

## Two tools, 109 capabilities

The model is offered exactly two tools:

| Tool | What it does | Schema cost |
|---|---|---|
| `codemode_execute` | Runs a short JavaScript program; every AlterEgo tool is a function inside it | ~560 chars |
| `codemode_search` | Finds a tool by name or description and returns its id and arguments | ~445 chars |

Everything else stays behind `execute`: `await alterego.shell_exec({command: "df -h /"})`,
`await alterego.web_fetch({url})`, all 109 of them. `CODEMODE_EXPOSE=execute,search` in
`mcp-servers.json` is the whole switch; the proxy hides the gateway's own `describe`, `refresh`
and `status` and refuses calls to them, so the visible surface cannot drift.

Why not one tool per capability: the primer plus the two schemas costs ~1,470 tokens of prefix
(cached after the first question), while 109 schemas would add roughly 12,000 tokens and a 4B
model picks badly from a list that long.

Measured behaviour on this machine: for a capability the app note does not list (audio devices)
the model writes `return await codemode.search("audio playback devices volume")` inside
`execute` — one turn, not two — then calls the tool it found. For listed capabilities it calls
them directly. The exposed `search` tool is the fallback for when it wants the catalogue before
writing any code.

### The browser tools the UI adds on its own

The Llama Chat web UI always offers a few browser-side tools next to the server's:
`get_info`, `get_datetime`, `run_javascript`, `search_chats`, `read_media`. They run in the
page, not on the machine, and `get_info` — whose description invites calls "when user asks about
local files or shell commands" — answers *"This environment is browser-only, it cannot read or
modify local files, and it cannot run shell commands"* unless llama-server was started with
`--agent`. A small model takes that at face value and tells the user it has no access, which is
what happened here.

The primer therefore names those tools, says they cannot reach this machine, and carries a worked
example for "can you check the local machine?" that calls `execute`. After that change the same
three questions (including "are you browser-only?") all go to `execute` and answer from
`alterego.system_info`. Leaving `--agent` off keeps the surface at two tools; do not turn it on
just to fix `get_info`.

## Running it like a product

The app started as a one-click toy. These are the pieces that make it something you can leave
running, hand to another machine, or fix at 2 a.m.

```bash
make                 # what the Makefile can do
make check           # bash/node/python syntax + every JSON config, no server
make test            # unit tests: exposure proxy, slot cache, spark.env (no model needed)
make preflight       # is this folder ready to start? settings, model, template
make status          # what the running install is doing (status.sh --json for monitors)
make doctor          # full health report; doctor.sh --deep adds a tool round trip
make upgrade         # pull, copy, rebuild the template, refresh the cache, restart
```

| Concern | What covers it |
|---|---|
| Bad settings, missing model or template | `preflight.sh` fails in one readable line before llama.cpp starts; both start scripts run it first |
| Is it up? How much memory? Which tools? | `status.sh` (and `--json`) with a verdict exit code for cron or a monitor |
| Token counters | `--metrics` is on; `status.sh` reads generated/prefill/request counts from `/metrics` |
| Crash recovery | `systemd/spark-*.service`: `Restart=always`, start limits, `ExecStartPre` preflight, sandboxed |
| Unbounded logs | `start-llamachat.sh` rotates at 8 MB; `logrotate/llamachat` for service installs |
| Regression on the tool surface | `tests/proxy.test.mjs` runs the real `codemode-expose.mjs` against a fake gateway; CI runs `make check test` |
| Upgrading | `upgrade.sh` copies only tracked files, so `spark.env`, models, builds and `slots/` survive |
| Removing it | `uninstall.sh` (`--purge` also drops the slot cache and logs) |
| Security posture | `SECURITY.md`: loopback only, no auth on the model port, what `ALTEREGO_DONTASK` really grants |

### What is deliberately still missing

Not oversights — decisions that belong to the person running it:

- **A license.** The repository has none, which is "all rights reserved" by default. Pick MIT
  or Apache-2.0 and add `LICENSE` before calling it distributable.
- **TLS and authentication.** The model port has none and is loopback-only on purpose. Serving
  it to another machine means a reverse proxy with both, and changing the UI's same-origin
  rule (llama-server rejects proxied browser requests when MCP tools are on).
- **Model integrity checks.** Model and drafter files are referenced by name, not by hash. Add
  `sha256sum` values next to them if downloads become part of setup.
- **Multi-user isolation.** One user, one bridge, one model. A second user means a second
  install and a second port.
- **Container/VM packaging.** The build is a local llama.cpp checkout plus a model file; there
  is no image, and `--slot-save-path` wants a writable volume.
## Known limits

- Mouse and keyboard tools need `ydotoold` (the `input` group plus a running daemon, which needs sudo once).
- `screenshot` returns a large base64 PNG the model cannot see; the app note has it save files with Spectacle instead. XFCE: window, screenshot, clipboard and input
  tools need KDE; the VM app note teaches `xprop`, `xfce4-screenshooter` and `xdg-open` instead.
- Llama Chat stops an agent run after `agenticMaxTurns` rounds (100 here); a browser that saved its own value keeps it.
- llama-server's own MCP call time limit is built in (not configurable in b12921).
- With MCP tools enabled, llama-server only accepts same-origin browser requests: open its own port, not a proxy.
