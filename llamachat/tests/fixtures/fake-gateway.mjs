// Stand-in for codemode/server.js: answers tools/list with three tools and tools/call with
// the name it received, so the exposure proxy can be tested without a model or a bridge.
import readline from "node:readline";

const tools = [
  { name: "execute", description: "run code", inputSchema: { type: "object" } },
  { name: "search", description: "find tools", inputSchema: { type: "object" } },
  { name: "status", description: "gateway status", inputSchema: { type: "object" } },
];

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\n");
  if (msg.method === "tools/list") reply({ tools });
  else if (msg.method === "tools/call") reply({ reached: msg.params?.name, content: [] });
  else reply({ ok: true });
});
