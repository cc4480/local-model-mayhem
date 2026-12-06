# Changelog

Versioning is by `VERSION`: a minor bump when a start script, a config key or the model
surface changes in a way you have to notice, a patch bump for everything else.

## 0.4.0

Production-readiness pass: the app was correct but not operable.

### Added

- `preflight.sh` validates `spark.env`, the model, the build, the generated template and every
  JSON config before anything starts; `run-spark.sh` and `start-llamachat.sh` both call it.
- `status.sh` (human and `--json`) with a verdict exit code: 0 healthy, 1 down, 2 degraded.
- `--metrics` on llama-server, so `status.sh` can read generated/prefill/request counters.
- `upgrade.sh` (pull, copy tracked files, rebuild the template, invalidate the slot, restart)
  and `uninstall.sh` (`--purge` also drops the slot cache and logs).
- Tests that need no model: `tests/test_sparkenv.py`, `tests/test_warm_primer.py`, and
  `tests/proxy.test.mjs` (the exposure proxy against a fake gateway). `make test` runs both.
- `Makefile` (`check`, `test`, `build`, `status`, `doctor`, `upgrade`, `clean`) and a GitHub
  Actions workflow running the same checks.
- Hardened systemd units (`Restart=always`, start limits, `ExecStartPre` preflight, sandbox
  settings) plus `systemd/README.md`; `logrotate/llamachat` for service installs.
- `SECURITY.md` (threat model, loopback rules) and `CHANGELOG.md`, `VERSION`.

### Fixed

- The primer slot cache only paid off for clients that send no system message (the web UI).
  `llama_alterego.py` built its own copy of the primer, which differed from the baked template,
  so every `chat.sh` request missed the cache and re-prefilled ~1,800 tokens (95 s instead of
  ~6 s). It now relies on the template and sends no system message when the template exists:
  `f_keep = 1.000` in `server.log`, and a follow-up turn prefills ~125 tokens in 4 s.

### Changed

- Logs rotate at 8 MB from `start-llamachat.sh` (one previous generation) instead of growing
  without bound.
- The primer says the client's browser-only tools cannot reach the machine (`get_info`), and
  carries a worked example for "can you check the local machine?".

## 0.3.0

- The primer slot cache: `warm-primer.py` saves the prefilled primer and restores it in 0.1 s,
  taking the first question of a start from 78.5 s to 5.5 s.
- `-ub 1024` (prefill 25.9 -> 29.1 tok/s), `--slot-save-path slots/`.

## 0.2.0

- Two tools instead of 109: `codemode_execute` and `codemode_search`, with
  `codemode-expose.mjs` filtering the gateway's tool list down to those.
- DSpark speculative decoding (`drafters/dspark-Paretrix-Balanced.gguf`).

## 0.1.0

- First working install: Spark-X2.6-4B, Llama Chat UI, codemode gateway, AlterEgo bridge,
  desktop launcher, `doctor.sh`.
