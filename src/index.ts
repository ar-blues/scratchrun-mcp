#!/usr/bin/env node

import { readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { callTool } from "./client.js";

// tools.json is the one definition of the tools; the remote endpoint
// (api.scratchrun.dev/mcp) serves a copy that a test keeps identical.
const TOOLS = JSON.parse(readFileSync(new URL("./tools.json", import.meta.url), "utf-8"));
const VERSION: string = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
).version;

// No key is not fatal: directories start the server to list its tools, and
// an agent without a key should be told how to get one, not see a crash.
const API_KEY = process.env.SCRATCHRUN_API_KEY || undefined;
if (!API_KEY) {
  process.stderr.write(
    "[scratchrun] SCRATCHRUN_API_KEY is not set: tools are listed, but calls will explain how to get a key.\n",
  );
}

const server = new Server(
  { name: "scratchrun", version: VERSION },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (request) =>
  callTool(request.params.name, (request.params.arguments ?? {}) as Record<string, unknown>, {
    apiKey: API_KEY,
    version: VERSION,
    fetch,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    random: Math.random,
    // stderr, not the tool result: visible to the operator, invisible to the model
    log: (msg) => console.error(msg),
  }),
);

await server.connect(new StdioServerTransport());
