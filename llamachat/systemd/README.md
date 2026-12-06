# Running llamachat as a user service

The desktop launchers (`install-launcher.sh`) are the default. These units are for a machine
that should bring llamachat back after a reboot or a crash with nobody clicking anything.

```bash
mkdir -p ~/.config/systemd/user
cp systemd/spark-*.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now spark-alterego.service spark-llama.service
loginctl enable-linger $USER        # stay running with no session
```

| | |
|---|---|
| `systemctl --user status spark-llama` | is it up, and why did it stop |
| `journalctl --user -u spark-llama -n 50` | `ExecStartPre` failures land here |
| `~/spark-test/status.sh` | the app's own view, `--json` for monitors |
| `~/spark-test/doctor.sh` | full report; `--deep` adds a tool round trip |

Notes:

- Both units assume the install is `~/spark-test`. Edit `WorkingDirectory`, `ExecStart` and
  `ReadWritePaths` if yours lives elsewhere.
- `spark-llama.service` gets a tight sandbox (read-only `/usr` and home, private `/tmp`, no new
  privileges). `spark-alterego.service` keeps home access because the desktop tools need it;
  if a window or input tool stops working, remove its `ProtectHome`/`PrivateTmp` lines first.
- The units append to the logs forever; install `logrotate/llamachat` into `/etc/logrotate.d/`
  when you run them this way. The desktop scripts rotate at 8 MB themselves.
- The primer cache works the same: the first start after a reboot warms it in the background
  (~70 s), every start after that answers in about five seconds.
