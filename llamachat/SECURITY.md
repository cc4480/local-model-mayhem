# Security

llamachat is built for one user on one machine. It gives a language model a shell on that
machine. Everything below follows from that.

## What listens, and who can reach it

| Port | What | Bound to | Authentication |
|---|---|---|---|
| 8081 (`SPARK_PORT`) | llama-server: API + Llama Chat UI | `127.0.0.1` | **none** |
| 8767 | AlterEgo bridge (desktop and shell tools) | `127.0.0.1` | pairing token in `alterego-run-linux/client_token` |
| 8093 | tool sandbox, when enabled | `127.0.0.1` | none |

The tool gateway (`codemode/server.js`) has no socket of its own: it is a stdio child of
llama-server, filtered by `codemode-expose.mjs` down to `execute` and `search`.

## The security model, in one line

Any local process running as your user can already run any command as your user, so the
control plane does not try to authenticate local callers. What matters is the boundary:
**nothing here may be reachable from the network, and nothing else on the machine gets more
authority than your own shell.**

That gives four rules:

1. Keep the loopback binding. Do not pass `--host 0.0.0.0` to llama-server and do not port
   forward. If you want it on another machine, put a reverse proxy in front with TLS and
   authentication, and treat every user of that proxy as a shell user on this box.
2. `ALTEREGO_DONTASK=1` means every tool runs with no prompt: file writes, `shell_exec`,
   power control. It is fine on a disposable test machine, it is not fine next to data you
   care about. It is off unless `spark.env` sets it.
3. The pairing token in `alterego-run-linux/client_token` is a credential. It is created
   `0600`; do not copy it into logs, issues, or a container image.
4. A page open in your browser can send requests to `127.0.0.1:8081` if it tries. llama-server
   rejects cross-origin requests when MCP tools are enabled, and the UI must be opened on
   the server's own port, not through a proxy.

## What the model can do

109 tools, all as your user: shell commands, file read/write, screenshots, window and input
control, clipboard, audio, power. `CODEMODE_SCOPE=off` (the default here) keeps the full set
inside one `execute` tool; the model cannot reach a tool that is not in the gateway's list,
and `codemode-expose.mjs` refuses calls to anything outside `CODEMODE_EXPOSE`.

Prompt injection is a real path to those tools: any text the model reads (a web page, a
document, a file) can ask it to run something. On a machine where you keep secrets, run with
`ALTEREGO_DONTASK` unset so each call is approved, or restrict `skills/cap-alterego.md` to
the read-only edition in `skills/editions/`.

## Secrets in files

| File | Why it matters |
|---|---|
| `spark.env` | search URLs, `ALTEREGO_DONTASK`, model paths. `git`-ignored |
| `alterego-run-linux/client_token` | bridge pairing token. `0600`; regenerate by deleting it and restarting |
| `server.log`, `codemode-run/calls.jsonl` | full prompts and tool arguments, including anything secret in them |
| `slots/primer-*.bin` | the prefilled primer, not private data |

Logs are `git`-ignored. Treat `calls.jsonl` as sensitive: it is the record of every command
the model ran.

## Reporting a problem

Open a GitHub security advisory on the repository rather than a public issue if the problem is
exploitable (a tool escape, a filter bypass in `codemode-expose.mjs`, a way to reach the
control plane from off-machine). For everything else, a normal issue is fine.

## Accepted risks

- No authentication on the model port: by design, loopback only.
- The bridge trusts any caller that holds the token; it does not audit who used it.
- The 4B model can be talked into mistakes by hostile text; the tool surface is not gated.
- `--slot-save-path` files are not integrity checked: a corrupted slot makes the next start
  slower (`./doctor.sh` reports it), not unsafe.
