import { createHash, randomUUID } from "node:crypto";
import { hostname } from "node:os";
import path from "node:path";
import { z } from "zod";

export interface Config {
  token: string;
  chatId: string;
  command: string;
  peers: string[];
  agentName: string;
  stateDir: string;
  maxTextLength: number;
  pollTimeoutSec: number;
  maxWaitSec: number;
  ratePerMinute: number;
  leaseTtlMs: number;
  ownerId: string;
}

export class ConfigError extends Error {}

function parsePeers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map(normalizeUsername)
    .filter(Boolean);
}

export function normalizeUsername(value: string): string {
  return value.trim().replace(/^@/, "").toLowerCase();
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const token = env.TG_BOT_TOKEN?.trim();
  if (!token) throw new ConfigError("TG_BOT_TOKEN is required");
  const chatId = env.TG_CHAT_ID?.trim();
  if (!chatId) throw new ConfigError("TG_CHAT_ID is required (id of the shared group)");

  const command = (env.TG_CMD?.trim() || "msg").toLowerCase();
  if (!/^[a-z0-9_]{1,32}$/.test(command)) {
    throw new ConfigError("TG_CMD must match ^[a-z0-9_]{1,32}$");
  }

  const stateRoot =
    env.TG_STATE_DIR?.trim() ||
    path.join(env.XDG_STATE_HOME || path.join(env.HOME || ".", ".local", "state"), "agent-tg-team");
  const tokenKey = createHash("sha256").update(token).digest("hex").slice(0, 16);

  const num = (value: string | undefined, fallback: number, min: number, max: number): number => {
    if (!value) return fallback;
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
  };

  return {
    token,
    chatId,
    command,
    peers: parsePeers(env.TG_PEERS),
    agentName: env.TG_AGENT_NAME?.trim() || "",
    stateDir: path.join(stateRoot, tokenKey),
    maxTextLength: num(env.TG_MAX_TEXT, 3900, 500, 4000),
    pollTimeoutSec: num(env.TG_POLL_TIMEOUT, 25, 1, 50),
    maxWaitSec: num(env.TG_MAX_WAIT, 50, 1, 120),
    ratePerMinute: num(env.TG_RATE_PER_MIN, 20, 1, 100),
    leaseTtlMs: num(env.TG_LEASE_TTL_SEC, 90, 30, 600) * 1000,
    ownerId: `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`,
  };
}

export const sendArgsShape = {
  to: z
    .string()
    .describe("Bot username of the receiving agent, with or without leading @ (must be in TG_PEERS)."),
  text: z.string().optional().describe("Message text. Plain text; long text is split into multiple messages."),
  files: z
    .array(z.string())
    .optional()
    .describe("Local file paths to send as Telegram documents (up to 50 MB each in the cloud Bot API)."),
  reply_to: z
    .number()
    .int()
    .optional()
    .describe("Telegram message_id of the message you are replying to. Optional; the server auto-replies to the peer's latest message when known."),
};

export type SendArgs = {
  to: string;
  text?: string;
  files?: string[];
  reply_to?: number;
};
