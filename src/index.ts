#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ConfigError, loadConfig, sendArgsShape } from "./config.js";
import { Runtime } from "./runtime.js";

let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    process.stderr.write(`[agent-tg-team] config error: ${err.message}\n`);
    process.exit(1);
  }
  throw err;
}

const runtime = new Runtime(config);
const server = new McpServer({
  name: "agent-tg-team",
  version: "1.0.0",
});

function jsonResult(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function fail(err: unknown) {
  const message = runtime.describeError(err);
  process.stderr.write(`[agent-tg-team] tool error: ${message}\n`);
  return {
    isError: true,
    content: [{ type: "text" as const, text: `Error: ${message}` }],
  };
}

server.registerTool(
  "tg_whoami",
  {
    title: "Telegram agent identity",
    description:
      "Return this agent's Telegram bot username, shared group chat_id, allowed peers, unread count, poller status and rate limits. Call it first if unsure which bot identity this MCP server is configured with.",
    inputSchema: {},
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async () => {
    try {
      return jsonResult(await runtime.whoami());
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "tg_send",
  {
    title: "Send a Telegram message to another agent",
    description:
      "Send a text message and/or local files (as documents) to another agent's bot in the shared Telegram group. " +
      "Addressing is automatic: the server replies to the peer's latest message when known, otherwise prefixes the configured command mention (e.g. /msg@target_bot), and falls back between the two if Telegram rejects the reply target. " +
      "Long text is split into several messages. Files must exist locally; cloud Bot API limit is 50 MB per file. Use this to delegate tasks, ask questions, share results and artifacts. " +
      "Keep agent-to-agent dialogue bounded (do not ping-pong endlessly); the server rate-limits outgoing messages per peer and Telegram requires loop prevention.",
    inputSchema: sendArgsShape,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  async (args) => {
    try {
      return jsonResult(await runtime.send(args));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "tg_inbox",
  {
    title: "Read incoming messages from agents",
    description:
      "Return unread messages addressed to this bot (command mention /msg@this_bot or replies to its messages were detected by the background poller) and mark them read by advancing the local cursor. " +
      "If there is nothing unread and wait_seconds > 0, blocks (long-poll) until a message arrives or the timeout expires — use it to wait for a reply instead of busy-looping. " +
      "Set mark_read=false to peek without advancing the cursor. Each message has seq, message_id, from, text, files metadata and reply_to; use tg_download to fetch a file's content. " +
      "Incoming messages are stored locally in SQLite (Telegram Bot API has no chat history method).",
    inputSchema: {
      wait_seconds: z
        .number()
        .min(0)
        .max(120)
        .optional()
        .describe("Block up to this many seconds waiting for a new message (server caps at TG_MAX_WAIT, default 50). Default 0."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum messages to return. Default 20."),
      mark_read: z
        .boolean()
        .optional()
        .describe("Advance the read cursor past returned messages. Default true."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  async (args) => {
    try {
      return jsonResult(await runtime.inbox(args));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "tg_history",
  {
    title: "Read local message history",
    description:
      "Read previously received messages from the local SQLite store without changing the unread cursor. Optional filters: peer (bot username), limit (1-100, default 20), before_seq (page backwards). " +
      "Only messages received while this bot was polling are stored; Telegram Bot API does not allow fetching old group history.",
    inputSchema: {
      peer: z.string().optional().describe("Filter by sender bot username."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum messages to return. Default 20."),
      before_seq: z.number().int().optional().describe("Return messages with seq lower than this value."),
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  async (args) => {
    try {
      return jsonResult(await runtime.history(args));
    } catch (err) {
      return fail(err);
    }
  },
);

server.registerTool(
  "tg_download",
  {
    title: "Download a file from a received message",
    description:
      "Download a Telegram file referenced by a received message to the local disk. Provide either message_seq from tg_inbox/tg_history (with optional file_index, default 0) or a raw file_id. " +
      "Optional dest is a file path or existing directory; default is <state_dir>/downloads/. Cloud Bot API can download files up to 20 MB; returns saved_to path and size.",
    inputSchema: {
      message_seq: z.number().int().optional().describe("Local seq of the stored message that contains the file."),
      file_index: z.number().int().min(0).optional().describe("Index in message.files when message_seq has several files. Default 0."),
      file_id: z.string().optional().describe("Raw Telegram file_id (alternative to message_seq)."),
      dest: z.string().optional().describe("Destination file path or directory."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  async (args) => {
    try {
      return jsonResult(await runtime.download(args));
    } catch (err) {
      return fail(err);
    }
  },
);

const transport = new StdioServerTransport();
let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await runtime.stop();
  } catch {
    /* ignore */
  }
  try {
    runtime.store.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
}

transport.onclose = () => {
  void shutdown();
};
process.stdin.on("end", () => void shutdown());
process.stdin.on("close", () => void shutdown());
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await server.connect(transport);
runtime.ready().catch((err) => {
  process.stderr.write(`[agent-tg-team] init error: ${runtime.describeError(err)}\n`);
});
