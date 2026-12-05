# alterego — this machine (KDE desktop, read-only)

Look, don't touch: the user's real Linux desktop (KDE Plasma). Every tool that reads works; every tool that changes something is denied by design.

## Order of operations

1. `alterego.system_info` — OS, host, user, load
2. `alterego.list_windows` / `alterego.active_window` — what is open on the desktop
3. `alterego.list_dir` / `alterego.read_file` — files in {{HOME}}
4. `alterego.search_files` (text inside files) / `alterego.search_filenames` (find files by name)
5. `alterego.list_processes`, `alterego.clipboard_get`

## Start here

| tool | args | returns |
|---|---|---|
| `alterego.system_info` | `{}` | `{system, release, hostname, user, cpu_percent, mem_percent}` |
| `alterego.list_windows` | `{limit?}` | `{windows: [{hwnd, pid, title, class, minimized}]}` |
| `alterego.active_window` | `{}` | `{hwnd, title, pid, process}` |
| `alterego.list_dir` | `{path}` | `{items: [{name, dir, size}], total}` |
| `alterego.read_file` | `{path}` | `{content}` |
| `alterego.search_files` | `{pattern, path}` (regex) | `{matches: [{file, line_number, line_content}]}` |
| `alterego.search_filenames` | `{pattern, path}` (glob, e.g. `*.py`) | `{files: [{path, size, modified}]}` |
| `alterego.list_processes` | `{limit?, offset?}` | `{processes: [{pid, exe, parent}], total}` |
| `alterego.clipboard_get` | `{}` | `{text}` |

## Gates

- Read-only machine. These return `{error: "denied by local approval"}`, so never call them; tell the user the machine is read-only: shell_exec, shell_pwsh, exec_background, write_file, edit_file, delete_file, create_dir, copy_file, move_file, type_text, hotkey, paste_text, mouse_move, mouse_click, mouse_scroll, focus_window, close_window, minimize_window, maximize_window, clipboard_set, kill_process, notify, speak, set_volume, power.
- There is no shell. Anything that needs a command (disk space, installed packages, running a script) cannot be done here: say so.
- `screenshot` does not work on this desktop (it times out). Describe the screen with `list_windows` and `active_window` instead.
- File tools only work inside {{HOME}}, with absolute paths.
- Network tools (web_fetch, web_search, http_headers, dns_query, tcp_check, browser_*) are refused with SCOPE DENIED. Tell the user; do not retry.
