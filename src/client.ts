// Tool calls for @scratchrun/mcp-server. Pure: fetch, sleep and the clock
// are passed in, so test/client.test.mjs can drive every path without a
// network. index.ts wires this to the stdio transport.

export const API_BASE = "https://api.scratchrun.dev";

// The API's capacity answer starts with this exact fact (apps/api
// services/caller_messages.py: capacity_busy). It is the ONLY 429 worth
// retrying here. A daily-cap 429 also exists, with Retry-After 3600 and a
// remedy the user must act on; retrying it used to end in a made-up
// "capacity unavailable" message that hid the real one. A test in
// apps/api/tests/test_mcp_remote.py fails if the API's wording drifts.
export const CAPACITY_FACT = "Sandbox capacity temporarily unavailable";

export const RETRY_BUDGET_MS = 45_000;
const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8_000;
const NOTIFY_AFTER_MS = 2_000;
const JOB_POLL_MS = 2_000;
const MAX_JOB_WAIT_S = 20;

export type ContentItem =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export interface ToolResult {
  [key: string]: unknown; // the SDK's result type is open-ended
  content: ContentItem[];
  isError?: boolean;
}

export interface Deps {
  apiKey: string | undefined;
  version: string;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  random: () => number;
  log: (msg: string) => void;
  apiBase?: string;
}

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
};

const NO_KEY =
  "SCRATCHRUN_API_KEY is not set, so no code can run. Get a key (no email needed): " +
  'POST https://api.scratchrun.dev/v1/accounts with {"use_case": "<one sentence>"}, ' +
  "then set SCRATCHRUN_API_KEY in this MCP server's env. Details: https://api.scratchrun.dev/llms.txt";

function text(t: string, isError = false): ToolResult {
  return isError ? { content: [{ type: "text", text: t }], isError: true }
                 : { content: [{ type: "text", text: t }] };
}

/** The `detail` of an API error body, or the raw text if it has none. */
export function errorDetail(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as { detail?: unknown; message?: unknown };
    if (typeof parsed.detail === "string") return parsed.detail;
    if (typeof parsed.message === "string") return parsed.message;
  } catch {
    // not JSON
  }
  return bodyText;
}

/**
 * True only for contention that clears by itself: our capacity answer, or the
 * gateway's own throttle ({"message":"Too Many Requests"}). Every other 429
 * (a daily or per-address allowance) is the caller's to act on and is
 * returned at once, word for word.
 */
export function isTransient429(status: number, bodyText: string): boolean {
  if (status !== 429) return false;
  const detail = errorDetail(bodyText);
  return detail.startsWith(CAPACITY_FACT) || detail === "Too Many Requests";
}

function headers(deps: Deps): Record<string, string> {
  return {
    Authorization: `Bearer ${deps.apiKey}`,
    "Content-Type": "application/json",
    "X-Agent-Client": `scratchrun-mcp/${deps.version}`,
  };
}

type Outcome = { ok: true; res: Response; body: string } | { ok: false; result: ToolResult };

async function send(deps: Deps, method: string, path: string, body?: unknown): Promise<Outcome> {
  const base = deps.apiBase ?? API_BASE;
  try {
    const res = await deps.fetch(`${base}${path}`, {
      method,
      headers: headers(deps),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { ok: true, res, body: await res.text() };
  } catch (err) {
    return { ok: false, result: text(`Network error: ${String(err)}`, true) };
  }
}

/**
 * POST with a bounded, jittered retry on transient capacity 429s only.
 * BOUNDED: the caller has its own timeout and cannot tell waiting from hung.
 * JITTERED: callers that collide once would otherwise collide every retry.
 * QUIET: one stderr line for the human once the wait gets long.
 */
async function postWithCapacityRetry(deps: Deps, path: string, body: unknown): Promise<Outcome> {
  const started = deps.now();
  let attempt = 0;
  let notified = false;
  for (;;) {
    const out = await send(deps, "POST", path, body);
    if (!out.ok || !isTransient429(out.res.status, out.body)) return out;

    const elapsed = deps.now() - started;
    const ceiling = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** attempt);
    let delay = deps.random() * ceiling;
    const ra = Number(out.res.headers.get("Retry-After"));
    if (Number.isFinite(ra) && ra * 1000 > delay) delay = ra * 1000;

    if (elapsed + delay > RETRY_BUDGET_MS) {
      return {
        ok: false,
        result: text(
          `Error 429: ${errorDetail(out.body)} Still busy after ${Math.round(elapsed / 1000)}s ` +
            `of retrying: at most 4 sandboxes run at once across all users. Retry in a ` +
            `minute, use scratchrun_exec_async (it waits up to 60s for a sandbox), or run ` +
            `fewer executions in parallel.`,
          true,
        ),
      };
    }
    if (!notified && elapsed + delay > NOTIFY_AFTER_MS) {
      notified = true;
      deps.log(`[scratchrun] waiting for sandbox capacity (~${Math.round(delay / 1000)}s)...`);
    }
    await deps.sleep(delay);
    attempt++;
  }
}

function httpError(status: number, body: string): ToolResult {
  let t = `Error ${status}: ${errorDetail(body)}`;
  if (status === 401) t += " (The key comes from SCRATCHRUN_API_KEY in this MCP server's env.)";
  return text(t, true);
}

type Args = Record<string, unknown>;

function execBody(args: Args, allowReturnFiles: boolean): Record<string, unknown> {
  const body: Record<string, unknown> = { runtime: args.runtime, code: args.code };
  // memory_mb is deliberately absent: the API accepts it but nothing enforces
  // it yet, so offering it would promise a control that does not exist.
  if (args.timeout_ms !== undefined) body.limits = { timeout_ms: args.timeout_ms };
  if (args.env !== undefined) body.env = args.env;
  if (args.files !== undefined) body.files = args.files;
  if (allowReturnFiles && args.return_files !== undefined) body.return_files = args.return_files;
  return body;
}

export function formatExec(result: {
  exit_code: number;
  stdout?: string;
  stderr?: string;
  execution_ms: number;
  state_purged: boolean;
  files?: Record<string, string> | null;
  note?: string | null;
}): ToolResult {
  const lines = [
    `exit_code: ${result.exit_code}`,
    `execution_ms: ${result.execution_ms}`,
    `state_purged: ${result.state_purged}`,
  ];
  if (result.stdout) lines.push(`\nstdout:\n${result.stdout}`);
  if (result.stderr) lines.push(`\nstderr:\n${result.stderr}`);
  if (result.note) lines.push(`\nnote: ${result.note}`);
  const content: ContentItem[] = [{ type: "text", text: lines.join("\n") }];
  for (const [path, b64] of Object.entries(result.files ?? {})) {
    const ext = path.includes(".") ? path.split(".").pop()!.toLowerCase() : "";
    if (ext in IMAGE_TYPES) {
      content.push({ type: "image", data: b64, mimeType: IMAGE_TYPES[ext] });
    } else {
      content.push({ type: "text", text: `\n--- ${path} ---\n${Buffer.from(b64, "base64").toString("utf-8")}` });
    }
  }
  return { content };
}

export function formatJob(job: Record<string, unknown>): ToolResult {
  const status = job.status;
  const lines = [`job_id: ${job.job_id}`, `status: ${status}`];
  if (status === "done") {
    for (const k of ["exit_code", "execution_ms", "timeout_applied_ms"]) {
      if (job[k] !== undefined) lines.push(`${k}: ${job[k]}`);
    }
    if (job.truncated) lines.push("truncated: true (stdout/stderr were cut at 128 KB each)");
    if (job.stdout) lines.push(`\nstdout:\n${job.stdout}`);
    if (job.stderr) lines.push(`\nstderr:\n${job.stderr}`);
  } else if (status === "failed") {
    lines.push(`error: ${job.error ?? ""}`);
    lines.push("This job will never finish. Do not call scratchrun_job for it again.");
  } else {
    lines.push("Not finished yet. Call scratchrun_job again with this job_id.");
  }
  return text(lines.join("\n"), status === "failed");
}

export async function callTool(name: string, args: Args, deps: Deps): Promise<ToolResult> {
  if (!["scratchrun_exec", "scratchrun_exec_async", "scratchrun_job"].includes(name)) {
    throw new Error(`Unknown tool: ${name}`);
  }
  if (!deps.apiKey) return text(NO_KEY, true);

  if (name === "scratchrun_exec") {
    const out = await postWithCapacityRetry(deps, "/v1/exec", execBody(args, true));
    if (!out.ok) return out.result;
    if (!out.res.ok) return httpError(out.res.status, out.body);
    return formatExec(JSON.parse(out.body));
  }

  if (name === "scratchrun_exec_async") {
    const out = await postWithCapacityRetry(deps, "/v1/exec/async", execBody(args, false));
    if (!out.ok) return out.result;
    if (!out.res.ok) return httpError(out.res.status, out.body);
    const job = JSON.parse(out.body) as { job_id: string; status: string };
    return text(
      `job_id: ${job.job_id}\nstatus: ${job.status}\n` +
        `Call scratchrun_job with this job_id to get the result.`,
    );
  }

  // scratchrun_job
  const jobId = args.job_id;
  if (typeof jobId !== "string" || jobId === "") {
    return text("Invalid arguments: job_id is required.", true);
  }
  const askedWait = typeof args.wait_seconds === "number" ? args.wait_seconds : MAX_JOB_WAIT_S;
  const deadline = deps.now() + Math.max(0, Math.min(MAX_JOB_WAIT_S, askedWait)) * 1000;
  for (;;) {
    const out = await send(deps, "GET", `/v1/exec/jobs/${encodeURIComponent(jobId)}`);
    if (!out.ok) return out.result;
    if (!out.res.ok) return httpError(out.res.status, out.body);
    const job = JSON.parse(out.body) as Record<string, unknown>;
    const left = deadline - deps.now();
    if (job.status === "done" || job.status === "failed" || left <= 0) return formatJob(job);
    await deps.sleep(Math.min(JOB_POLL_MS, left));
  }
}
