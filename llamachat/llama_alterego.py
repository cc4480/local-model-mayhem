#!/usr/bin/env python3
"""Chat with the local Spark-X2.6-4B llama-server and let it call AlterEgo's MCP tools.

By default all 109 AlterEgo tools are sent to the model (~12k tokens of schema;
llama-server runs with -c 32768 to fit them). The first request has to process
that whole prompt on CPU (several minutes); later requests reuse the cache.
Narrow it with --tools safe (8 read-only tools) or --tools a,b,c; --list shows all.

--target codemode starts the codemode gateway from ~/super-anything instead: 5 tools
(search / describe / execute / refresh / status) in front of ~650 tools from 14 servers.
The model writes JavaScript for `execute`. Its trace and catalog copy live in codemode-run/.

Run with the bridge's venv (it has the mcp>=2 client):
  alterego-pc-agent/.venv/bin/python llama_alterego.py --target codemode
  alterego-pc-agent/.venv/bin/python llama_alterego.py --list
  alterego-pc-agent/.venv/bin/python llama_alterego.py -p "What OS is this machine running?"
  alterego-pc-agent/.venv/bin/python llama_alterego.py -p "..." --tools system_info,list_dir,read_file
  alterego-pc-agent/.venv/bin/python llama_alterego.py            # interactive chat
"""
import argparse, asyncio, contextlib, json, os, shutil, sys, time, urllib.request

from mcp import ClientSession
from mcp.client.stdio import StdioServerParameters, stdio_client
from mcp.shared._httpx_utils import create_mcp_http_client

# The streamable-http client was renamed between mcp releases. Keep the stdio path (the one
# this install uses) importable under either name, and fail only when the bridge path is used.
try:
    from mcp.client.streamable_http import streamable_http_client
except ImportError:   # mcp 1.x: streamablehttp_client(...) yields (read, write, get_session_id)
    try:
        from mcp.client.streamable_http import streamablehttp_client as streamable_http_client
    except ImportError:
        streamable_http_client = None

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import sparkenv  # noqa: E402  (SPARK_PORT from spark.env; 8080 is SearXNG on the desktop)
LLAMA_URL = os.environ.get("LLAMA_URL", sparkenv.base() + "/v1/chat/completions")
# --target real: linux-provider bridge acting on this machine (run-alterego-linux.sh)
# --target mock: in-memory mock bridge, touches nothing real (run-alterego-mock.sh)
TARGETS = {
    "real": ("http://127.0.0.1:8767/mcp", os.path.join(HERE, "alterego-run-linux", "client_token"),
             os.path.expanduser("~")),
    "mock": ("http://127.0.0.1:8766/mcp", os.path.join(HERE, "alterego-run", "client_token"),
             "/mockhome"),
    "codemode": None,  # stdio gateway, see CODEMODE_DIR
}
# --target codemode: the gateway from ~/super-anything, launched over stdio. It uses
# its own upstreams.json (so ${CODEMODE_ROOT} paths resolve) but writes its trace,
# status and catalog to codemode-run/ so the existing install's files are untouched.
CODEMODE_DIR = os.environ.get("CODEMODE_DIR") or (
    os.path.join(HERE, "codemode") if os.path.isdir(os.path.join(HERE, "codemode"))
    else os.path.expanduser("~/super-anything/.mcp-cli-bridge/codemode"))
CODEMODE_RUN = os.path.join(HERE, "codemode-run")
SERVER_BLURBS = {
    "alterego": "this PC: system info, files, shell, windows, screenshots, mouse, keyboard, browser",
    "rea": "reverse engineering", "rea-android": "Android reverse engineering",
    "webcrawl": "web fetching/crawling", "cli-bridge": "command-line tools",
}

CODEMODE_SYSTEM = """You control this Linux PC (user home: {home}) and other local tools through a code-mode gateway. It hides {ntools} tools from {nservers} server(s) behind 5 tools:
- search: find tools by keywords, e.g. {{"query": "list directory"}}. Returns tool ids such as alterego.list_dir with their arguments.
- describe: full argument schema for one tool id, e.g. {{"tool": "alterego.list_dir"}}.
- execute: run JavaScript. "code" is the body of an async function and MUST `return` a value. Call tools with `await alterego.system_info({{}})` or `await codemode.call('rea-android.some_tool', {{...}})`. Results come back as parsed JSON. Return only what you need.
- status: gateway health. refresh: re-scan servers (only if asked).
Servers: {servers}.
Typical flow: search for the tool, then execute code that calls it. Example execute code:
const info = await alterego.system_info({{}});
return {{os: info.system, host: info.hostname}};
Answer directly when no tool is needed."""


SKILL_DIRS = [os.path.join(HERE, "skills"),
              os.path.expanduser("~/super-anything/.dsh-standalone/home/skills")]


def app_note(server):
    """The cap-* playbook for one upstream, super-anything style: ./skills/cap-<name>.md
    (machine-specific) first, else super-anything's cap-<name>[-anything]/SKILL.md."""
    for d in SKILL_DIRS:
        for cand in (f"cap-{server}.md", f"cap-{server}/SKILL.md", f"cap-{server}-anything/SKILL.md"):
            p = os.path.join(d, cand)
            if os.path.exists(p):
                text = open(p).read()
                if text.startswith("---"):          # drop YAML frontmatter
                    text = text.split("---", 2)[2]
                return text.strip()
    return None


def load_primer(home, ntools, servers, names, exec_name="execute", search_name="search"):
    """System prompt for --target codemode: codemode-primer.md (what code mode is,
    rules, worked examples) plus the cap-* note of every connected upstream.
    exec_name is the execute tool's name as the client exposes it
    ("execute" here, "codemode_execute" in Llama Chat)."""
    core = os.path.join(HERE, "codemode-primer.md")
    if not os.path.exists(core):
        return None
    parts = [open(core).read()] + [n for n in map(app_note, names) if n]
    text = "\n\n".join(parts)
    return (text.replace("{{HOME}}", home).replace("{{NTOOLS}}", str(ntools))
                .replace("{{SERVERS}}", servers).replace("{{EXEC}}", exec_name)
                .replace("{{SEARCH}}", search_name))


def codemode_params():
    os.makedirs(CODEMODE_RUN, exist_ok=True)
    catalog = os.path.join(CODEMODE_RUN, "catalog.json")
    src = os.path.join(CODEMODE_DIR, ".catalog.json")
    if not os.path.exists(catalog) and os.path.exists(src):
        shutil.copy(src, catalog)   # otherwise the first run builds it with `refresh`
    env = dict(os.environ)  # keep DISPLAY/WAYLAND/DBUS so alterego's desktop tools work
    env.update(CODEMODE_CATALOG=catalog,
               CODEMODE_TRACE=os.path.join(CODEMODE_RUN, "calls.jsonl"),
               CODEMODE_STATUS_FILE=os.path.join(CODEMODE_RUN, "status.json"))
    node = shutil.which("node") or "node"
    return StdioServerParameters(command=node, args=["server.js"], cwd=CODEMODE_DIR, env=env)

# --tools safe: read-only tools that are useful and small (no approval needed).
SAFE_TOOLS = ["system_info", "list_dir", "read_file", "search_filenames",
                 "list_processes", "list_windows", "active_window", "file_info"]


def to_openai(tool):
    return {"type": "function", "function": {
        "name": tool.name,
        "description": (tool.description or "").strip(),
        "parameters": tool.input_schema or {"type": "object", "properties": {}}}}


def mcp_result_text(res):
    """Flatten an MCP CallToolResult to text for the model (images are summarized)."""
    parts = []
    for c in res.content or []:
        if getattr(c, "type", None) == "text":
            parts.append(c.text)
        else:
            parts.append(f"[{getattr(c, 'type', 'content')} omitted]")
    if not parts and getattr(res, "structured_content", None) is not None:
        parts.append(json.dumps(res.structured_content))
    text = "\n".join(parts)
    if res.is_error:
        text = "ERROR: " + text
    return text


def llama(body):
    req = urllib.request.Request(LLAMA_URL, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=3600))


async def chat_turn(session, tools, messages, args):
    """Run model <-> tools until the model answers in plain text."""
    for step in range(args.max_steps):
        body = {"messages": messages, "tools": tools, "tool_choice": "auto",
                "max_tokens": args.max_tokens}
        if args.think:
            body["reasoning_effort"] = args.effort
        else:   # default: no thinking channel, just the primer and the tools
            body["chat_template_kwargs"] = {"enable_thinking": False}
        t0 = time.time()
        d = await asyncio.to_thread(llama, body)
        m = d["choices"][0]["message"]
        u = d.get("usage", {})
        print(f"  \033[2m[model {time.time()-t0:.1f}s, prompt {u.get('prompt_tokens')} tok, "
              f"output {u.get('completion_tokens')} tok]\033[0m")
        if args.show_thinking and m.get("reasoning_content"):
            print(f"  \033[2m💭 {m['reasoning_content'].strip()}\033[0m")
        tcs = m.get("tool_calls") or []
        if not tcs:
            answer = (m.get("content") or "").strip()
            print(f"\n\033[1massistant:\033[0m {answer}\n")
            messages.append({"role": "assistant", "content": answer})
            return
        messages.append({"role": "assistant", "content": m.get("content") or "",
                         "reasoning_content": m.get("reasoning_content") or "", "tool_calls": tcs})
        for tc in tcs:
            name, raw = tc["function"]["name"], tc["function"]["arguments"]
            try:
                fargs = json.loads(raw) if isinstance(raw, str) else (raw or {})
                res = await session.call_tool(name, fargs)
                out = mcp_result_text(res)
            except Exception as e:
                fargs, out = raw, f"ERROR: {e}"
            shown = out if len(out) < 400 else out[:400] + f"… ({len(out)} chars)"
            if name == "execute" and isinstance(fargs, dict) and "code" in fargs:
                code = "\n       ".join(str(fargs["code"]).splitlines())
                print(f"  🔧 execute:\n       {code}\n     → {shown}")
            else:
                print(f"  🔧 {name}({json.dumps(fargs, ensure_ascii=False)})\n     → {shown}")
            if len(out) > args.max_result_chars:   # keep within the 4096-token context
                out = out[:args.max_result_chars] + "\n…[truncated]"
            messages.append({"role": "tool", "tool_call_id": tc.get("id", ""), "content": out})
    print("  ⚠ stopped: too many tool steps")


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("-p", "--prompt", help="one-shot prompt (omit for interactive chat)")
    ap.add_argument("--tools", default="all",
                    help="'all' (default), 'safe', or comma-separated tool names")
    ap.add_argument("--list", action="store_true", help="list every bridge tool and exit")
    ap.add_argument("--target", choices=list(TARGETS), default=os.environ.get("LLAMA_TOOLS_TARGET", "codemode"),
                    help="codemode (default) = every tool through the codemode gateway, one execute tool; "
                         "real = raw bridge tools on :8767; mock = in-memory test bridge")
    ap.add_argument("--max-steps", type=int, default=8, help="max tool rounds per question")
    ap.add_argument("--home", help="home folder the file tools are jailed to (default: per target)")
    ap.add_argument("--system", help="replace the default system prompt")
    ap.add_argument("--think", action="store_true",
                    help="turn the thinking channel on (off by default)")
    ap.add_argument("--effort", choices=["low", "high"], default="low",
                    help="thinking effort when --think is on")
    ap.add_argument("--show-thinking", action="store_true")
    ap.add_argument("--max-tokens", type=int, default=1024)
    ap.add_argument("--max-result-chars", type=int, default=3000)
    args = ap.parse_args()

    async with contextlib.AsyncExitStack() as stack:
        if args.target == "codemode":
            args.home = args.home or os.path.expanduser("~")
            print(f"gateway: codemode (node server.js in {CODEMODE_DIR})")
            os.makedirs(CODEMODE_RUN, exist_ok=True)
            errlog =stack.enter_context(open(os.path.join(CODEMODE_RUN, "gateway.log"), "a"))
            r, w = await stack.enter_async_context(stdio_client(codemode_params(), errlog=errlog))
        else:
            bridge_url, token_file, default_home = TARGETS[args.target]
            args.home = args.home or default_home
            token = open(token_file).read().strip()
            print(f"bridge: {args.target} ({bridge_url})")
            hc = await stack.enter_async_context(
                create_mcp_http_client(headers={"Authorization": f"Bearer {token}"}))
            if streamable_http_client is None:
                raise SystemExit("this mcp package has no streamable-http client; use --target codemode")
            streams = await stack.enter_async_context(streamable_http_client(bridge_url, http_client=hc))
            r, w = streams[0], streams[1]
        session = await stack.enter_async_context(ClientSession(r, w))
        await session.initialize()
        all_tools = (await session.list_tools()).tools
        if args.list:
            for t in all_tools:
                print(f"{t.name:22} {(t.description or '').splitlines()[0][:100]}")
            print(f"\n{len(all_tools)} tools")
            return
        by_name = {t.name: t for t in all_tools}
        if args.tools == "all" and args.target == "codemode":
            wanted = ["execute"]   # super-anything style: one tool; search/describe/call live inside it
        elif args.tools == "all":
            wanted = list(by_name)
        elif args.tools == "safe":
            wanted = SAFE_TOOLS
        else:
            wanted = [n.strip() for n in args.tools.split(",") if n.strip()]
        missing = [n for n in wanted if n not in by_name]
        if missing:
            sys.exit(f"unknown tool(s): {', '.join(missing)} (see --list)")
        tools = [to_openai(by_name[n]) for n in wanted]
        shown = ", ".join(wanted) if len(wanted) <= 12 else f"{', '.join(wanted[:8])}, … (+{len(wanted) - 8} more)"
        print(f"model gets {len(tools)} of {len(all_tools)} tools: {shown}"
              f"  (~{len(json.dumps(tools)) // 4} tokens of schema)")
        if len(tools) > 20:
            print("  first request processes the full tool list on CPU — expect a few minutes; later turns are cached")

        if args.system:
            system = args.system
        elif args.target == "codemode":
            st = json.loads(mcp_result_text(await session.call_tool("status", {})))
            if not st["catalog"]["tools"] or st["catalog"]["stale"]:
                print("  building the codemode tool catalog (first run)…")
                await session.call_tool("refresh", {})
                st = json.loads(mcp_result_text(await session.call_tool("status", {})))
            names = sorted(st.get("upstreams") or st.get("servers") or {})
            servers = ", ".join(f"{n} ({SERVER_BLURBS[n]})" if n in SERVER_BLURBS else n for n in names)
            print(f"  codemode: {st['catalog']['tools']} tools from {len(names)} server(s): {', '.join(names)}")
            baked = os.path.join(HERE, "spark-chat-template.jinja")
            if os.path.exists(baked):
                # The template already carries the primer (build-template.py baked it in) and
                # llama-server prepends it. Sending a second copy from here would differ by a
                # token and miss the primer slot cache, so send no system message at all.
                system = None
                print("  primer: from spark-chat-template.jinja, so the saved slot cache applies")
            else:
                system = load_primer(args.home, st["catalog"]["tools"], ", ".join(names), names)
                if system:
                    print(f"  primer: {len(system) // 4} tokens (codemode-primer*.md)")
                else:
                    system = CODEMODE_SYSTEM.format(home=args.home, ntools=st["catalog"]["tools"],
                                                    nservers=len(names), servers=servers)
        else:
            system = (
                f"You can act on the user's computer through tools. The user's home folder is "
                f"{args.home}; file tools only work inside it, so always use absolute paths "
                f"under {args.home}. Call tools when they help; answer directly when they don't.")
        messages = [{"role": "system", "content": system}] if system else []
        if args.prompt:
            print(f"\n\033[1myou:\033[0m {args.prompt}")
            messages.append({"role": "user", "content": args.prompt})
            await chat_turn(session, tools, messages, args)
            return
        print("interactive chat — Ctrl-D or 'exit' to quit, '/reset' to clear history")
        while True:
            try:
                line = input("\033[1myou:\033[0m ").strip()
            except EOFError:
                break
            if line in ("exit", "quit"):
                break
            if line == "/reset":
                del messages[1:]; print("  (history cleared)"); continue
            if line:
                messages.append({"role": "user", "content": line})
                await chat_turn(session, tools, messages, args)


if __name__ == "__main__":
    asyncio.run(main())
