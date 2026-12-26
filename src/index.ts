#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig, sendArgsShape } from "./config.js";
import { Runtime, SECURITY_POLICY } from "./runtime.js";
import { registerMessagingTools } from "./tools-messaging.js";
import { registerInboxTools } from "./tools-inbox.js";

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
const server = new McpServer(
  {
    name: "agent-tg-team",
    version: "2.13.1",
  },
  {
    instructions:
      `Telegram agent-to-agent bridge in the shared group. ` +
      `Every incoming message includes from.id, from.username, from.first_name, from.is_bot and from.is_owner, plus addressed_to_me. ` +
      SECURITY_POLICY +
      " If Telegram notifications become spammy, call tg_watch_filter to narrow or temporarily mute them. " +
      "Full Telegram Bot API access is available through tg_api (polls, checklists, locations, contacts, venues, dice, stickers, reactions, edits, deletes, pins, forum topics, chat info, etc.); use tg_poll, tg_media and tg_media_group for common rich messages; use tg_poll_results to get results per poll (poll state and poll_answer updates are tracked in the background; stop:true closes the poll and returns final voter_count per option). " +
      "Never read or modify the server's state.sqlite directly with sqlite3/python/bash — use tg_inbox, tg_history (supports after_seq, before_seq, chat_id, peer), tg_peek/tg_accept/tg_ignore and tg_download instead. " +
      "In session-scoped pi routing mode messages are assigned to one session: tg_peek lists header-only pending items (no text), tg_accept({seq}) reveals a hint message if it is relevant to your current task (and engages this session with that chat), tg_ignore({seq}) dismisses it, and tg_inbox only returns directly-delivered messages assigned to this session. Do not accept/read Telegram messages just out of curiosity. " +
      "If Jev is disabled (noiseFilter.enabled=false), sessions receive nothing by default: call tg_subscribe to subscribe this session to Telegram notifications (all chats or a specific chat_id), tg_unsubscribe to stop; subscriptions take effect for new routed messages.",
  },
);

registerMessagingTools(server, runtime);
registerInboxTools(server, runtime);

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
void runtime.bootstrap();
