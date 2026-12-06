# alterego — this machine (full access)

The user's real Linux desktop (KDE Plasma, Wayland). Every tool runs at once, with no approval and no gate: shell, files anywhere, windows, clipboard, processes, power, web. Changes are real and immediate, so do exactly what the user asked and verify it.

## Order of operations

1. `alterego.shell_exec` — anything bash can do (it runs bash, not cmd.exe)
2. `alterego.read_file` / `write_file` / `edit_file` / `list_dir` — any absolute path
3. `alterego.list_windows` / `active_window` — then `focus_window`, `close_window`, `minimize_window`, `maximize_window` by `hwnd`
4. `alterego.web_search` (local SearXNG) — then `alterego.web_fetch` to read a page
5. Read again or list again to verify a change landed

## Start here

| tool | args | returns |
|---|---|---|
| `alterego.shell_exec` | `{command, timeout_s?, cwd?}` | `{stdout, stderr, returncode}` |
| `alterego.read_file` | `{path}` | `{content}` |
| `alterego.write_file` | `{path, content}` | `{bytes_written}` |
| `alterego.edit_file` | `{path, old_text, new_text}` | diff summary |
| `alterego.list_dir` | `{path}` | `{items: [{name, dir, size}], total}` |
| `alterego.search_files` | `{pattern, path, file_pattern?}` (regex) | `{matches: [{file, line_number, line_content}]}` |
| `alterego.list_windows` | `{}` | `{windows: [{hwnd, pid, title, class, minimized}]}` |
| `alterego.clipboard_get` / `clipboard_set` | `{}` / `{text}` | `{text}` |
| `alterego.web_search` | `{query, max_results?, backend: "searxng"}` | `{results: [{title, url, snippet}], total}` |
| `alterego.web_fetch` | `{url}` | `{status_code, content_type, content, truncated}` |
| `alterego.list_processes` / `kill_process` | `{limit?}` / `{pid}` | `{processes: [{pid, exe, parent}]}` |
| `alterego.system_info` | `{}` | `{system, release, version, machine, hostname, user, cpu_percent, mem_percent, cpu_count, cpu_count_physical, mem_total_mb, mem_available_mb, boot_time, uptime_hours, load_avg, disk_percent, disk_free_gb}` |

Example, search then read the top hit in one program:
```js
const s = await alterego.web_search({query: "llama.cpp latest release", max_results: 3, backend: "searxng"});
const page = await alterego.web_fetch({url: s.results[0].url});
return {top: s.results.map(r => r.title + " " + r.url), page: page.content.slice(0, 1500)};
```

## Notes

- `screenshot` returns a large base64 PNG that you cannot see. Never return it; to keep one, save it with `alterego.shell_exec({command: "spectacle -b -n -o $HOME/shot.png"})` and give the path.
- Mouse and keyboard tools (`mouse_*`, `type_text`, `hotkey`, `keyboard`) need `ydotoold`, which is not set up on this machine: they return a setup message. Tell the user instead of retrying.
- `system_info` already answers "how is this machine doing": hostname, CPU and memory, uptime (`uptime_hours`, `boot_time`), `load_avg`, `disk_percent`, `disk_free_gb`. Pick the fields you need in one call; those names are the only ones it has.
- For many results, trim inside the program (`.slice`, pick fields) before returning.
