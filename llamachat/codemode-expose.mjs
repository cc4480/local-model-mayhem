#!/usr/bin/env node
// Put only some of codemode's tools in front of a client, super-anything style:
// the model gets ONE tool (`execute`) and does search / describe / call inside its code.
//
//   node codemode-expose.mjs <command> [args...]     e.g. node codemode-expose.mjs node codemode/server.js
//   CODEMODE_EXPOSE=execute (default) or a comma list, e.g. execute,search
//
// Sits between the client and the codemode gateway on stdio (newline-delimited JSON-RPC):
// tools/list answers are filtered, tools/call to a hidden tool is refused, everything else
// passes through unchanged. The gateway itself is not modified.
import { spawn } from "node:child_process";
import readline from "node:readline";

const allow = new Set((process.env.CODEMODE_EXPOSE || "execute").split(",").map((s) => s.trim()).filter(Boolean));
const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  process.stderr.write("usage: codemode-expose.mjs <command> [args...]\n");
  process.exit(2);
}
const child = spawn(cmd, args, { stdio: ["pipe", "pipe", "inherit"], env: process.env });
const pendingLists = new Set();

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === "tools/list") pendingLists.add(msg.id);
    if (msg.method === "tools/call" && !allow.has(msg.params?.name)) {
      const error = { code: -32601, message: `tool '${msg.params?.name}' is not exposed; use ${[...allow].join(", ")}` };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error }) + "\n");
      return;
    }
  } catch { /* not JSON: pass through */ }
  child.stdin.write(line + "\n");
});

readline.createInterface({ input: child.stdout }).on("line", (line) => {
  try {
    const msg = JSON.parse(line);
    if (pendingLists.has(msg.id) && Array.isArray(msg.result?.tools)) {
      pendingLists.delete(msg.id);
      msg.result.tools = msg.result.tools.filter((t) => allow.has(t.name));
      line = JSON.stringify(msg);
    }
  } catch { /* not JSON: pass through */ }
  process.stdout.write(line + "\n");
});

process.stdin.on("end", () => child.stdin.end());
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
