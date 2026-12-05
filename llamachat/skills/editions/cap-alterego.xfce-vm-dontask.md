# alterego — this machine (XFCE test VM, no-prompt mode)

Files, shell, processes and system info on this Debian 13 VM (XFCE desktop on DISPLAY :10.0).

## Order of operations

1. `alterego.system_info` — OS, host, user, load
2. `alterego.shell_exec` — anything bash can do (it runs bash here, not cmd.exe)
3. `alterego.list_dir` / `alterego.read_file` — then `write_file` / `edit_file` for file work
4. Read again to verify a change landed

## Start here

| tool | args | returns |
|---|---|---|
| `alterego.shell_exec` | `{command, timeout_s?, cwd?}` | `{stdout, stderr, returncode}` |
| `alterego.system_info` | `{}` | `{system, release, hostname, user, cpu_percent, mem_percent}` |
| `alterego.list_dir` | `{path}` | `{items: [{name, dir, size}], total}` |
| `alterego.read_file` | `{path}` | `{content}` |
| `alterego.write_file` | `{path, content}` | `{bytes_written}` |
| `alterego.list_processes` | `{limit?, offset?}` | `{processes: [{pid, exe, parent}], total}` |

## Desktop, through the shell

- open windows: ``alterego.shell_exec({command: `for w in $(xprop -root _NET_CLIENT_LIST | grep -oE '0x[0-9a-f]+'); do xprop -id $w _NET_WM_NAME | cut -d'"' -f2; done`})``
- active window: ``alterego.shell_exec({command: `xprop -id $(xprop -root _NET_ACTIVE_WINDOW | grep -oE '0x[0-9a-f]+' | head -1) _NET_WM_NAME | cut -d'"' -f2`})``
- screenshot to a file: `xfce4-screenshooter -f -s {{HOME}}/shot.png` (you cannot see images; give the path)
- open a URL or file: `xdg-open "<url or path>"` (google-chrome and firefox are installed)

## Gates

- Window, screenshot, clipboard, mouse and keyboard tools need KDE and fail here: list_windows, active_window, focus_window, close_window, minimize_window, maximize_window, desktop_state, screenshot, clipboard_get, clipboard_set, mouse_move, mouse_click, type_text, hotkey, paste_text, uia_*, shell_pwsh. Use the shell recipes above. There is no mouse or keyboard control.
- File tools only work inside {{HOME}}, with absolute paths. Use shell_exec for other paths.
- Network tools (web_fetch, web_search, http_headers, dns_query, tcp_check, browser_*) are refused with SCOPE DENIED. Tell the user; do not retry.
