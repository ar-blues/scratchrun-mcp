// End-to-end over stdio: the built server starts with NO key, answers
// initialize and tools/list, and a tool call explains how to get a key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ENTRY = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TOOLS = JSON.parse(readFileSync(new URL("../src/tools.json", import.meta.url), "utf-8"));
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf-8")).version;

function session() {
  const env = { ...process.env };
  delete env.SCRATCHRUN_API_KEY;
  const child = spawn(process.execPath, [ENTRY], { env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiting = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      waiting.get(msg.id)?.(msg);
    }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");
  const request = (id, method, params) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method}`)), 5000);
      waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
      send({ jsonrpc: "2.0", id, method, params });
    });
  return { child, send, request };
}

test("starts without a key, lists tools, and a call explains how to get one", async () => {
  const { child, send, request } = session();
  try {
    const init = await request(1, "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" },
    });
    assert.equal(init.result.serverInfo.version, VERSION);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });

    const list = await request(2, "tools/list", {});
    assert.deepEqual(list.result.tools.map((t) => t.name), TOOLS.map((t) => t.name));

    const call = await request(3, "tools/call", { name: "scratchrun_exec", arguments: { runtime: "bash", code: "echo" } });
    assert.equal(call.result.isError, true);
    assert.match(call.result.content[0].text, /SCRATCHRUN_API_KEY is not set/);
    assert.equal(child.exitCode, null, "server must still be running");
  } finally {
    child.kill();
  }
});
