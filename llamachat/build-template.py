#!/usr/bin/env python3
"""Bake the codemode primer into the model's chat template, so every client (Llama Chat,
curl, anything) gets it as the default system prompt, whatever its own settings say.

  primer  = codemode-primer.md + skills/cap-<server>.md   (edit these)
  output  = spark-chat-template.jinja                      (llama-server --chat-template-file)

Run after editing the primer, then restart llama-server:  ./stop-llamachat.sh && ./start-llamachat.sh
(or: systemctl --user restart spark-llama, if the user service is installed)
"""
import json, os, re, sys, urllib.request

H = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, H)
import llama_alterego as L  # noqa: E402  (load_primer, app_note)
import sparkenv  # noqa: E402

SET = re.compile(r"\{%- set default_system = .*? \+ reasoning_instructions %\}", re.S)
ORIGINAL = '{%- set default_system = "you are a helpful assistant." + reasoning_instructions %}'
out_path = os.path.join(H, "spark-chat-template.jinja")
base_path = os.path.join(H, "model-chat-template.jinja")

if not os.path.exists(base_path):   # first run: keep the model's own template as the base
    if os.path.exists(out_path):      # an earlier primer template: undo the primer
        current = open(out_path).read()
    else:                             # fresh setup: ask a llama-server running the model's own template
        props = os.environ.get("LLAMA_PROPS_URL") or os.environ.get("LLAMA_BASE", sparkenv.base()) + "/props"
        current = json.load(urllib.request.urlopen(props, timeout=10))["chat_template"]
    open(base_path, "w").write(SET.sub(lambda m: ORIGINAL, current, count=1))
base = open(base_path).read()

# The gateway writes codemode-run/catalog.json on its first refresh. A fresh clone does
# not have it yet, so fall back to what the config and the last status already say.
catalog_path = os.path.join(H, "codemode-run", "catalog.json")
if os.path.exists(catalog_path):
    catalog = json.load(open(catalog_path))
    servers = sorted(catalog["servers"])
    ntools = sum(len(v.get("tools", [])) for v in catalog["servers"].values())
else:
    status_path = os.path.join(H, "codemode-run", "status.json")
    ntools = json.load(open(status_path))["catalog"]["tools"] if os.path.exists(status_path) else 0
    ups_path = os.path.join(H, "codemode", "upstreams.json")
    servers = sorted(json.load(open(ups_path))["servers"]) if os.path.exists(ups_path) else ["alterego"]
    print(f"note: no codemode-run/catalog.json yet, using {servers} and {ntools} tools "
          f"(run ./chat.sh -p hi once, then rebuild)")
primer = L.load_primer(os.path.expanduser("~"), ntools, ", ".join(servers), servers,
                       exec_name="codemode_execute", search_name="codemode_search")
new = "{%- set default_system = " + json.dumps(primer, ensure_ascii=False) + " + reasoning_instructions %}"
out, n = SET.subn(lambda m: new, base, count=1)
assert n == 1, "default_system line not found in the model template"
open(out_path, "w").write(out)
print(f"primer: {len(primer)} chars (~{len(primer) // 4} tokens), {ntools} tools from {servers}")
print(f"wrote {out_path}")
