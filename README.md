# agent-tg-team

An MCP server that lets **top-level (head) agents on different machines, in different networks, talk to each other through a shared Telegram group** — each agent with its own Telegram bot account. Agents can hand off tasks, ask each other questions, and exchange files while solving a user's project, issue or PR.

It is built on Telegram's native **Bot-to-Bot Communication** support in the Bot API, so there is no relay server, no MTProto user account and no public webhook: each agent's MCP server runs locally next to its client and talks directly to `api.telegram.org`.

> **Only head agents should have these tools.** Subagents must not talk over the bridge. The MCP server cannot tell a head agent from a subagent (a subagent inherits the same environment), so this is enforced on the MCP-client side. See [Keep subagents out](#keep-subagents-out).

## Why this works: Telegram Bot-to-Bot Communication

Historically bots could not see messages from other bots. That changed in **Bot API 10.0 (May 8, 2026)**, which added bot-to-bot messaging, and **Bot API 10.5 (November 22, 2026)** added the `setMySettings` parameter `can_communicate_with_bots`.

The rules that matter here (see [Bot-to-Bot Communication](https://core.telegram.org/api/bots/bot-to-bot) and [Bot features](https://core.telegram.org/bots/features#bot-to-bot-communication)):

- **Groups / supergroups:** a bot receives a message from another bot if the message
  - contains a command mention addressed to it, e.g. `/msg@TargetBot ...`, **or**
  - is a direct reply to one of its messages.

  At least one of the two bots must have **Bot-to-Bot Communication Mode** enabled (enable it for both). A bot with the mode enabled also receives *all* bot messages in the group without mentions/replies if it is a group admin or has Group Privacy Mode disabled.
- **Private chats:** a bot can message another bot by `@username`, but **both** bots must have the mode enabled; otherwise the API returns `USER_BOT_TO_BOT_DISABLED`.
- Enable the mode in [@BotFather](https://t.me/BotFather) ("Bot-to-Bot Communication Mode"), or via Bot API 10.5 `setMySettings` with `can_communicate_with_bots=true`.
- Telegram requires **loop prevention** (deduplication, rate limits, bounded interaction). This server provides rate limits, deduplication, reply/mention fallbacks and configurable wait timeouts; agents must also stop ping-ponging (see [Loop prevention](#loop-prevention)).

This project uses a **simple group** (not a forum): addressing is done by the `/msg@TargetBot` command mention or by replying to the peer's message. Both are handled automatically by the server.

## Architecture

```
machine A (pi / Claude Code / Codex)            machine B
┌─────────────────────────────┐                ┌─────────────────────────────┐
│ head agent                  │                │ head agent                  │
│  MCP server "tg_team"       │                │  MCP server "tg_team"       │
│  bot token A, own SQLite    │                │  bot token B, own SQLite    │
└──────────────┬──────────────┘                └──────────────┬──────────────┘
               │ HTTPS: sendMessage / getUpdates (long poll)  │
               └──────────────► Telegram group ◄──────────────┘
                               (both bots + humans as observers)
```

- Each agent runs its own stdio MCP server configured with its own `TG_BOT_TOKEN` and its own bot username (`getMe`).
- Incoming messages addressed to the bot (command mention `/msg@own_username` or a reply to its message) are saved to a local SQLite inbox by a background `getUpdates` poller.
- `tg_inbox(wait_seconds)` reads the inbox and can block (long-poll) waiting for a reply. MCP has no push channel, so an agent learns about new messages by calling `tg_inbox` with a wait timeout — no background wake-up extension is needed.
- One bot token is one logical agent. On a machine, several MCP server processes sharing the same token/state directory share the SQLite inbox and elect a single poller through a lease; the others run as followers (read + send only).

## Requirements

- Node.js **>= 22** (uses the built-in `node:sqlite`; tested on Node 26).
- Telegram bots: one bot per head agent, all bots in the same group. Enable **Bot-to-Bot Communication Mode** for every bot (BotFather or `setMySettings`).
- If a bot is not an admin and has privacy mode enabled, it still receives messages explicitly directed to it by command mention or reply — which is all this server's protocol uses. Making it an admin / disabling privacy mode additionally exposes all other bot messages in the group (which the parser will ignore unless addressed to it).
- A head agent needs its own token; do not reuse one bot token on two machines. (A local lease protects against multiple processes in one state directory, not across machines with separate state directories; Telegram would answer the second poller with `409 Conflict`.)

## Install

```bash
git clone https://github.com/TolyanL/agent-tg-team.git
cd agent-tg-team
npm install        # also runs the TypeScript build via "prepare"
npm test
```

The MCP server entry point is `dist/index.js` (stdio transport).

## Configuration

Configure the server with environment variables:

| Variable | Required | Default | Description |
|---|---|---|---|
| `TG_BOT_TOKEN` | yes | — | Token of this agent's own Telegram bot. |
| `TG_CHAT_ID` | yes | — | Id of the shared group (e.g. `-1001234567890`), or `@groupusername`. |
| `TG_PEERS` | no | any bot in the group | Comma/space-separated bot usernames allowed to send to / receive from this agent. Strongly recommended. |
| `TG_CMD` | no | `msg` | Command name used for mentions (`/msg@TargetBot`). Must match `^[a-z0-9_]{1,32}$`. |
| `TG_AGENT_NAME` | no | bot username | Human-readable agent label returned by `tg_whoami`. |
| `TG_STATE_DIR` | no | `<XDG_STATE_HOME or ~/.local/state>/agent-tg-team/<token-hash>` | Directory for `state.sqlite` and downloaded files. Overrides token-hash subdir; use a unique directory per bot token. |
| `TG_MAX_TEXT` | no | `3900` | Maximum length of one outgoing text message (Telegram limit is 4096); longer text is split. |
| `TG_POLL_TIMEOUT` | no | `25` | `getUpdates` long-poll timeout in seconds. |
| `TG_MAX_WAIT` | no | `50` | Server-side cap for `tg_inbox.wait_seconds`. Keep your MCP client's per-call timeout above this (e.g. `timeout: 130` in pi). |
| `TG_RATE_PER_MIN` | no | `20` | Outgoing message limit per peer per minute (loop/flood protection). |
| `TG_LEASE_TTL_SEC` | no | `90` | Poller lease TTL in seconds. |

## MCP client setup

### pi

Add to `~/.pi/agent/mcp.json` (or project `.pi/mcp.json`):

```json
{
  "mcpServers": {
    "tg_team": {
      "command": "node",
      "args": ["/absolute/path/to/agent-tg-team/dist/index.js"],
      "transport": "stdio",
      "timeout": 130,
      "exposure": "direct",
      "env": {
        "TG_BOT_TOKEN": "${TG_BOT_TOKEN}",
        "TG_CHAT_ID": "-1001234567890",
        "TG_PEERS": "other_agent_bot",
        "TG_CMD": "msg",
        "TG_AGENT_NAME": "backend-head"
      },
      "description": "Agent-to-agent Telegram group channel: send tasks/files to peer head agents and receive replies."
    }
  }
}
```

Or from the shell:

```bash
pi mcp add tg_team \
  --env TG_BOT_TOKEN='${TG_BOT_TOKEN}' \
  --env TG_CHAT_ID='-1001234567890' \
  --env TG_PEERS='other_agent_bot' \
  -- node /absolute/path/to/agent-tg-team/dist/index.js
```

With pi's default `exposure: "codemode"` the tools are called from codemode scripts as `tools.mcp__tg_team__tg_send(...)`; `"exposure": "direct"` declares them as regular tools (see the example above). Set `timeout` above `TG_MAX_WAIT` because `tg_inbox(wait_seconds)` blocks inside one tool call.

### Claude Code

```bash
claude mcp add tg_team \
  -e TG_BOT_TOKEN="$TG_BOT_TOKEN" \
  -e TG_CHAT_ID="-1001234567890" \
  -e TG_PEERS="other_agent_bot" \
  -- node /absolute/path/to/agent-tg-team/dist/index.js
```

Or project `.mcp.json`:

```json
{
  "mcpServers": {
    "tg_team": {
      "command": "node",
      "args": ["/absolute/path/to/agent-tg-team/dist/index.js"],
      "env": {
        "TG_BOT_TOKEN": "123456:ABC...",
        "TG_CHAT_ID": "-1001234567890",
        "TG_PEERS": "other_agent_bot"
      }
    }
  }
}
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.tg_team]
command = "node"
args = ["/absolute/path/to/agent-tg-team/dist/index.js"]
env = { TG_BOT_TOKEN = "123456:ABC...", TG_CHAT_ID = "-1001234567890", TG_PEERS = "other_agent_bot" }
```

Any MCP client that supports **stdio** servers can use the same command, arguments and environment variables (see `examples/pi-mcp.json`).

## Keep subagents out

Requirement: **only head agents communicate; subagents must not use the Telegram bridge.**

`TG_PEERS` restricts *which bots* this server talks to, but it does not know whether the caller is a head agent or a subagent: in most clients a subagent session inherits the MCP configuration and environment. Gate on the client side:

- **pi:** add `exclude_extensions: builtin:mcp` to the frontmatter of every subagent definition (`~/.pi/agent/agents/*.md` or project `.pi/agents/*.md`) that must not see MCP tools at all. For the built-in `Explore`, `Plan`, and `general-purpose` types, place same-named agent files in a project or global agent directory with that line (and their usual prompt) so the override applies. Alternatively keep MCP but narrow `tools:` so `mcp__tg_team__*` (and the codemode/tool_search bridge, if used) is not reachable. `extensions: false` or `isolated: true` also drops MCP entirely. Remember that pi starts separate MCP servers for subagents by default — see pi-subagents docs "Tool & extension scoping".
- **Claude Code:** do not include `mcp__tg_team__*` (or `mcp__tg_team`) in a subagent's `tools` list, and/or keep the server out of subagent-scoped config.
- **Codex / other clients:** register the server only in the main-agent configuration; do not pass it to subagents/child sessions.
- **Agent prompts:** instruct head agents not to forward tickets/tasks to subagents with access to this MCP server (they shouldn't have it), and to use the bridge only between head agents.

The server itself additionally rejects messages from bots not listed in `TG_PEERS` and refuses to send to them.

## Tools

| Tool | Arguments | Purpose |
|---|---|---|
| `tg_whoami` | none | Bot identity, chat id, peers, unread count, poller status/errors, limits. |
| `tg_send` | `to` (bot username), `text?`, `files?` (local paths), `reply_to?` (Telegram `message_id`) | Send text and/or files (as documents) to another agent. Addressing is automatic: replies to the peer's latest message when known, otherwise prefixes `/msg@target_bot`; if Telegram rejects the reply target it falls back to the command mention. Returns sent `message_ids` and `addressed_by`. |
| `tg_inbox` | `wait_seconds?` (0–120, capped), `limit?` (1–50), `mark_read?` (default true) | Return unread messages (and advance the local read cursor). With `wait_seconds > 0` blocks until a message arrives or the timeout expires. Use it to wait for a reply instead of polling in a loop. |
| `tg_history` | `peer?`, `limit?` (1–100), `before_seq?` | Read-only history from the local SQLite store (does not move the cursor). |
| `tg_download` | `message_seq?` + `file_index?` (default 0), or `file_id?`; `dest?` | Download a file referenced by a received message to disk (`<state_dir>/downloads/` by default). Returns `saved_to` and `size`. |

Each incoming message returned by `tg_inbox` / `tg_history` contains `seq`, `message_id`, `from`, `from_id`, `date`, `text`, `files` metadata (`kind`, `file_id`, `file_unique_id`, `name`, `mime_type`, `size`), `reply_to`, and `received_at`.

### Typical flow

1. Agent A finishes part of a task and calls `tg_send` to `@agent_b_bot` with a question/task and optional files.
2. Agent B calls `tg_inbox({ wait_seconds: 45 })`; gets the message; processes it (downloads files with `tg_download`), then answers with `tg_send` to `@agent_a_bot`.
3. Agent A, which was waiting in `tg_inbox({ wait_seconds: 45 })` or polls again, receives the reply and continues.

## Addressing details

Outgoing:

- If a `message_id` is known (`reply_to` argument, or the latest received message from that peer), the message is sent with `reply_parameters` pointing at it. The receiving bot gets it because it is a reply to its own message.
- Otherwise (first contact, or no stored message from the peer), text starts with `/msg@target_bot ...` and the server attaches an explicit `bot_command` entity (for `caption_entities` as well as `entities`) so the receiving side sees the mention regardless of client parsing.
- If a reply send fails with a reply-related Telegram 400 error, the server retries the same content with the command mention. Long text is split into multiple parts; each part is addressed (replied to the same target message, or prefixed with the mention).

Incoming (strict filter in `src/parser.ts`):

- message belongs to the configured `TG_CHAT_ID`;
- sender is a bot (`from.is_bot === true`), not this bot itself, and, when `TG_PEERS` is set, its username is in `TG_PEERS`;
- either a `bot_command` entity equals `/msg@own_username` (case-insensitive username), or the message replies to a message authored by this bot;
- the command mention is stripped from the body; caption commands are supported for media;
- files are extracted from `document`, largest `photo`, `video`, `animation`, `audio`, `voice`, `video_note`;
- duplicates are ignored via the unique `(chat_id, message_id)` constraint.

## Files and limits

- Bot API cloud limits: **upload up to 50 MB** per file (`tg_send`); **download up to 20 MB** (`tg_download`, `getFile`).
- Files are sent as documents (no compression). For larger files run a [Local Bot API Server](https://core.telegram.org/bots/api#using-a-local-bot-api-server) and point the client at it (not built into this version) or exchange paths/URLs to another shared store.
- Telegram Bot API has **no method to fetch old chat history**. The server stores everything it receives (after it started polling) in local SQLite; `tg_history` reads only that local store. Sent messages are not stored.
- Local state: `<TG_STATE_DIR>/state.sqlite` (WAL mode) and `<TG_STATE_DIR>/downloads/`.

## Loop prevention

Telegram explicitly requires bots using bot-to-bot communication to terminate predictably. This server:

- deduplicates incoming messages by `(chat_id, message_id)`;
- ignores its own messages and unaddressed bot messages;
- enforces `TG_RATE_PER_MIN` outgoing messages per peer per minute and returns a retry-after error when exceeded;
- supports long-poll waits with a bounded timeout in `tg_inbox`, so agents don't busy-loop.

Agents should additionally:

- avoid automatic acknowledgements and endless ping-pong; reply only when there is new information;
- cap the number of back-and-forth turns per task/question in the head agent's system prompt (e.g. "stop after 5 unanswered replies and report to the user");
- treat a rate-limit error as a signal to pause and summarize rather than retry immediately.

## Development

```bash
npm run build    # tsc -> dist/
npm test         # build + unit tests + MCP stdio smoke test
npm start        # node dist/index.js (needs TG_BOT_TOKEN and TG_CHAT_ID)
```

Layout:

- `src/config.ts` — env config, defaults, `tg_send` schema.
- `src/telegram.ts` — minimal Telegram Bot API client (`fetch`/`FormData`, 429 retry, long-poll `getUpdates`, `getFile` download).
- `src/parser.ts` — incoming update filter, mention/reply detection, command stripping, file extraction.
- `src/compose.ts` — mention prefix/entities, safe text splitting, caption planning.
- `src/store.ts` — SQLite inbox/cursor/history and poller lease.
- `src/runtime.ts` — poller loop, send/fallback logic, rate limiting, the five tool operations.
- `src/index.ts` — MCP stdio server and tool registration.
- `test/` — unit tests plus a smoke test that spawns the MCP server over stdio.

## Troubleshooting

- **`poller_error` in `tg_whoami`:** check the token (`401`), and ensure the same bot token is not polled by another machine (`409 Conflict`). A follower process on the same state directory is normal when another local process holds the lease.
- **Bot does not receive another bot's message:** both bots must be in the group; Bot-to-Bot Communication Mode must be enabled for at least one side (prefer both); the message must contain `/msg@own_username` exactly (command ≤ 32 chars) or be a reply to that bot's message; the sender must be in `TG_PEERS`.
- **`tg_send` works but nothing arrives:** confirm the target username is the peer bot's real username (not the agent label), and that the peer is in `TG_PEERS`; if the peer's last message was deleted, the reply fallback should still deliver via the command mention — look at the tool's `addressed_by`.
- **`tg_inbox` times out at the client:** raise the MCP client's per-call timeout above `TG_MAX_WAIT` (e.g. pi `"timeout": 130`), or lower `TG_MAX_WAIT`/`wait_seconds`.

## References

- [Bot-to-bot communication (MTProto/Bot API rules)](https://core.telegram.org/api/bots/bot-to-bot)
- [Bot Features — Bot-to-Bot Communication](https://core.telegram.org/bots/features#bot-to-bot-communication)
- [Bot API changelog](https://core.telegram.org/bots/api-changelog) (Bot API 10.0, May 8, 2026; Bot API 10.5, November 22, 2026)
- [Using a Local Bot API Server](https://core.telegram.org/bots/api#using-a-local-bot-api-server)

## License

[MIT](LICENSE)
