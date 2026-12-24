# @scratchrun/mcp-server

MCP server for [ScratchRun](https://scratchrun.dev) — ephemeral, MicroVM-isolated code execution for AI agents.

Each call runs in a fresh hardware-isolated MicroVM. The VM is hard-purged after execution. No state, no files, nothing persists between calls.

## Install

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "scratchrun": {
      "command": "npx",
      "args": ["-y", "@scratchrun/mcp-server"],
      "env": {
        "SCRATCHRUN_API_KEY": "sr_live_your_key_here"
      }
    }
  }
}
```

Get an API key (no email needed): `POST https://api.scratchrun.dev/v1/accounts` with
`{"use_case": "<one sentence>"}`, or sign up at [scratchrun.dev](https://scratchrun.dev).
Without a key the server still starts and lists its tools; a call then says how to get one.

### Remote (no install)

The same tools are served over Streamable HTTP at `https://api.scratchrun.dev/mcp`.
Listing tools needs no key; tool calls need `Authorization: Bearer sr_live_...`.

```json
{
  "mcpServers": {
    "scratchrun": {
      "type": "http",
      "url": "https://api.scratchrun.dev/mcp",
      "headers": { "Authorization": "Bearer sr_live_your_key_here" }
    }
  }
}
```

## Tools

### `scratchrun_exec`

Runs code and waits for the result. A synchronous call leaves about 22s for your code.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `runtime` | `python3.12` \| `python3.11` \| `node20` \| `bash` | yes | Runtime to use |
| `code` | string | yes | Code to execute; it runs in the sandbox working directory |
| `timeout_ms` | integer | no | Timeout in ms (default 10000, max 30000; about 22s is available) |
| `env` | object | no | Environment variables — use for secrets, not code strings |
| `files` | object | no | Files to write first. Keys are paths **relative to the working directory** (`"data.csv"`, `"in/x.json"`); a leading `/` is ignored |
| `return_files` | string[] | no | Files to return after the run (base64; images render inline). Relative paths are read from the working directory |

There is no memory parameter: memory is the same for every sandbox, and a
per-call limit is not enforced yet.

### `scratchrun_exec_async` and `scratchrun_job`

For work up to 100s. `scratchrun_exec_async` takes the same parameters (except
`return_files`) and returns a `job_id` at once. `scratchrun_job` with that
`job_id` waits up to `wait_seconds` (default and max 20) and returns the
status: `queued` (call again), `done` (exit code and output) or `failed` (stop).

**Example — run Python and return a chart:**

```json
{
  "runtime": "python3.12",
  "code": "import matplotlib.pyplot as plt\nimport numpy as np\nx = np.linspace(0, 10, 100)\nplt.plot(x, np.sin(x))\nplt.savefig('plot.png')",
  "return_files": ["plot.png"]
}
```

### Errors

When all sandboxes are busy, the server retries for up to 45s, then reports it.
Any other refusal (for example the daily allowance) is returned at once, word
for word, with what to do about it.

## Isolation

- Hardware-virtualized MicroVM per execution (own kernel, not a shared-kernel container)
- `TerminateMicroVM` called unconditionally after every run — VM destroyed, never reused
- RFC 1918 private ranges are blocked. Link-local `169.254.x.x` is **not**: an
  instance-metadata service is reachable. Measured 2026-11-04: it returned 404
  on every role and credential path, because no IAM role is attached — and a
  daily CI check fails if one ever is.
- Code runs as root on a writable filesystem, with the default container
  capability set (no network administration); `/tmp` is ordinary disk inside
  the VM. All of it is destroyed with the VM.

## Latency

Measured latency is published in one place, [scratchrun.dev](https://scratchrun.dev); limits are in [llms.txt](https://api.scratchrun.dev/llms.txt). Every call boots a fresh hardware-isolated MicroVM and destroys it afterwards; real workloads take as long as the work takes.

## License

MIT
