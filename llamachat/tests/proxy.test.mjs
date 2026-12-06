// codemode-expose.mjs: the filter that keeps the model at two tools.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function start(expose) {
  const env = { ...process.env };
  if (expose === undefined) delete env.CODEMODE_EXPOSE;
  else env.CODEMODE_EXPOSE = expose;
  const child = spawn(
    process.execPath,
    [path.join(ROOT, "codemode-expose.mjs"), process.execPath, path.join(ROOT, "tests/fixtures/fake-gateway.mjs")],
    { stdio: ["pipe", "pipe", "inherit"], env },
  );
  const waiting = [];
  readline.createInterface({ input: child.stdout }).on("line", (line) => {
    const resolve = waiting.shift();
    if (resolve) resolve(JSON.parse(line));
  });
  const send = (msg) =>
    new Promise((resolve, reject) => {
      waiting.push(resolve);
      child.stdin.write(JSON.stringify(msg) + "\n");
      setTimeout(() => reject(new Error("no reply within 5 s")), 5000).unref();
    });
  return { child, send };
}

test("tools/list shows only the exposed tools", async (t) => {
  const p = start("execute,search");
  t.after(() => p.child.kill());
  const reply = await p.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(reply.result.tools.map((x) => x.name), ["execute", "search"]);
});

test("the default exposure is execute alone", async (t) => {
  const p = start(undefined);
  t.after(() => p.child.kill());
  const reply = await p.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.deepEqual(reply.result.tools.map((x) => x.name), ["execute"]);
});

test("a hidden tool is refused before it reaches the gateway", async (t) => {
  const p = start("execute,search");
  t.after(() => p.child.kill());
  const reply = await p.send({
    jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "status", arguments: {} },
  });
  assert.equal(reply.error.code, -32601);
  assert.match(reply.error.message, /not exposed/);
  assert.equal(reply.result, undefined, 'the gateway never saw the call');
});

test("an exposed call passes through unchanged", async (t) => {
  const p = start("execute,search");
  t.after(() => p.child.kill());
  const reply = await p.send({
    jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "execute", arguments: { code: "return 1" } },
  });
  assert.equal(reply.result.reached, "execute");
});
