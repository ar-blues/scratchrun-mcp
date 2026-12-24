// Unit tests for src/client.ts (run against dist/ by `npm run build`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { callTool, isTransient429, CAPACITY_FACT, RETRY_BUDGET_MS } from "../dist/client.js";

const TOOLS = JSON.parse(readFileSync(new URL("../src/tools.json", import.meta.url), "utf-8"));

const CAPACITY_BODY = JSON.stringify({
  detail: "Sandbox capacity temporarily unavailable. This clears by itself: wait a few seconds.",
});
const DAILY_CAP_BODY = JSON.stringify({
  detail: "Daily execution limit reached (200 per day). It resets at 00:00 UTC. Tell the person you work for.",
});
const OK_BODY = JSON.stringify({
  sandbox_id: "sb_1", status: "terminated", exit_code: 0, stdout: "hi\n", stderr: "",
  execution_ms: 12, state_purged: true,
});

function response(status, body, headers = {}) {
  return new Response(body, { status, headers });
}

/** Deps with a scripted fetch and a fake clock that sleep() advances. */
function deps(responses, overrides = {}) {
  const calls = [];
  const logs = [];
  let t = 0;
  const queue = [...responses];
  return {
    calls,
    logs,
    d: {
      apiKey: "sr_live_test",
      version: "9.9.9",
      fetch: async (url, init) => {
        calls.push({ url, init });
        const next = queue.length > 1 ? queue.shift() : queue[0];
        if (next instanceof Error) throw next;
        return next();
      },
      sleep: async (ms) => { t += ms; },
      now: () => t,
      random: () => 0.5,
      log: (m) => logs.push(m),
      ...overrides,
    },
  };
}

const EXEC = { runtime: "bash", code: "echo hi" };

// --- the daily-cap 429 is not swallowed -------------------------------------------

test("daily-cap 429 is returned at once, verbatim, with no retry", async () => {
  const { d, calls } = deps([() => response(429, DAILY_CAP_BODY, { "Retry-After": "3600" })]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(calls.length, 1, "must not retry a daily cap");
  assert.equal(r.isError, true);
  assert.equal(r.content[0].text, `Error 429: ${JSON.parse(DAILY_CAP_BODY).detail}`);
  assert.doesNotMatch(r.content[0].text, /capacity/i);
});

test("no-email allowance 429 is returned verbatim too", async () => {
  const body = JSON.stringify({ detail: "Daily execution limit reached (25 per day, shared by all keys without an email created from your address). Sign up with an email." });
  const { d, calls } = deps([() => response(429, body, { "Retry-After": "3600" })]);
  const r = await callTool("scratchrun_exec_async", EXEC, d);
  assert.equal(calls.length, 1);
  assert.match(r.content[0].text, /25 per day/);
});

test("a 429 with an unknown body is not retried", async () => {
  const { d, calls } = deps([() => response(429, "slow down")]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(calls.length, 1);
  assert.equal(r.content[0].text, "Error 429: slow down");
});

test("isTransient429 classification", () => {
  assert.equal(isTransient429(429, CAPACITY_BODY), true);
  assert.equal(isTransient429(429, JSON.stringify({ message: "Too Many Requests" })), true);
  assert.equal(isTransient429(429, DAILY_CAP_BODY), false);
  assert.equal(isTransient429(503, CAPACITY_BODY), false);
  assert.equal(isTransient429(429, ""), false);
  assert.ok(CAPACITY_FACT.length > 10);
});

// --- capacity is retried, then reported ----------------------------------------------

test("capacity 429 is retried and then succeeds", async () => {
  let n = 0;
  const { d, calls } = deps([() => (++n < 3 ? response(429, CAPACITY_BODY) : response(200, OK_BODY))]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(calls.length, 3);
  assert.equal(r.isError, undefined);
  assert.match(r.content[0].text, /exit_code: 0/);
});

test("capacity retry is bounded and the final error keeps the API's words", async () => {
  const { d, calls } = deps([() => response(429, CAPACITY_BODY, { "Retry-After": "10" })]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(r.isError, true);
  assert.ok(r.content[0].text.startsWith(`Error 429: ${JSON.parse(CAPACITY_BODY).detail}`));
  assert.ok(calls.length >= 2 && calls.length <= Math.ceil(RETRY_BUDGET_MS / 10_000) + 1);
});

// --- request shape -------------------------------------------------------------------

test("sends X-Agent-Client and the key, and never memory_mb", async () => {
  const { d, calls } = deps([() => response(200, OK_BODY)]);
  await callTool("scratchrun_exec", { ...EXEC, timeout_ms: 5000, memory_mb: 64, files: { "a.txt": "x" } }, d);
  const { url, init } = calls[0];
  assert.equal(url, "https://api.scratchrun.dev/v1/exec");
  assert.equal(init.headers["X-Agent-Client"], "scratchrun-mcp/9.9.9");
  assert.equal(init.headers.Authorization, "Bearer sr_live_test");
  const body = JSON.parse(init.body);
  assert.deepEqual(body.limits, { timeout_ms: 5000 });
  assert.deepEqual(body.files, { "a.txt": "x" });
  assert.equal(JSON.stringify(body).includes("memory_mb"), false);
});

test("async omits limits when timeout_ms is not given, and drops return_files", async () => {
  const { d, calls } = deps([() => response(202, JSON.stringify({ job_id: "job_1", status: "queued" }))]);
  const r = await callTool("scratchrun_exec_async", { ...EXEC, return_files: ["x"] }, d);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(calls[0].url, "https://api.scratchrun.dev/v1/exec/async");
  assert.equal(body.limits, undefined, "omitted timeout means the whole job budget");
  assert.equal(body.return_files, undefined);
  assert.match(r.content[0].text, /job_id: job_1/);
});

// --- job polling -----------------------------------------------------------------------

test("job polls until done", async () => {
  let n = 0;
  const { d, calls } = deps([() => response(200, JSON.stringify(
    ++n < 3 ? { job_id: "job_1", status: "queued" }
            : { job_id: "job_1", status: "done", exit_code: 0, stdout: "42\n", stderr: "", execution_ms: 40000 }))]);
  const r = await callTool("scratchrun_job", { job_id: "job_1" }, d);
  assert.equal(calls.length, 3);
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].url, "https://api.scratchrun.dev/v1/exec/jobs/job_1");
  assert.match(r.content[0].text, /status: done[\s\S]*42/);
});

test("job wait is bounded and returns queued with advice", async () => {
  let t = 0;
  const { d } = deps([() => response(200, JSON.stringify({ job_id: "job_1", status: "queued" }))],
                     { sleep: async (ms) => { t += ms; }, now: () => t });
  const r = await callTool("scratchrun_job", { job_id: "job_1", wait_seconds: 99 }, d);
  assert.ok(t <= 20_000, `waited ${t}ms`);
  assert.match(r.content[0].text, /again/);
});

test("job failed is an error that says stop", async () => {
  const { d } = deps([() => response(200, JSON.stringify({ job_id: "j", status: "failed", error: "boom" }))]);
  const r = await callTool("scratchrun_job", { job_id: "j" }, d);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /never finish/);
});

test("job id is URL-encoded", async () => {
  const { d, calls } = deps([() => response(404, JSON.stringify({ detail: "no such job" }))]);
  await callTool("scratchrun_job", { job_id: "../v1/accounts" }, d);
  assert.equal(calls[0].url, "https://api.scratchrun.dev/v1/exec/jobs/..%2Fv1%2Faccounts");
});

// --- no key, errors --------------------------------------------------------------------

test("no key: no request, and the error says how to get one", async () => {
  const { d, calls } = deps([() => response(200, OK_BODY)], { apiKey: undefined });
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(calls.length, 0);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /v1\/accounts/);
});

test("401 keeps the API detail and names the env var", async () => {
  const { d } = deps([() => response(401, JSON.stringify({ detail: "invalid api key." }))]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.match(r.content[0].text, /^Error 401: invalid api key\. .*SCRATCHRUN_API_KEY/);
});

test("network error is reported, not thrown", async () => {
  const { d } = deps([new Error("ECONNRESET")]);
  const r = await callTool("scratchrun_exec", EXEC, d);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Network error: .*ECONNRESET/);
});

test("unknown tool throws", async () => {
  const { d } = deps([() => response(200, OK_BODY)]);
  await assert.rejects(callTool("rm_rf", {}, d), /Unknown tool/);
});

// --- schema ------------------------------------------------------------------------------

test("no tool offers memory_mb", () => {
  for (const t of TOOLS) assert.equal("memory_mb" in t.inputSchema.properties, false, t.name);
});

test("files are documented as relative to the working directory, not absolute", () => {
  for (const t of TOOLS) {
    const f = t.inputSchema.properties.files;
    if (!f) continue;
    assert.match(f.description, /RELATIVE to the sandbox working directory/);
    assert.match(f.description, /leading "\/" is ignored/);
    assert.doesNotMatch(f.description, /Keys are absolute/);
  }
});
