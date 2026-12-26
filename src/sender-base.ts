import fs from "node:fs";
import path from "node:path";
import { normalizeUsername, type Config } from "./config.js";
import type { Store } from "./store.js";
import { Telegram, TelegramError } from "./telegram.js";
import { ToolError } from "./errors.js";
import { isPrivateChatId, type BotIdentity } from "./format.js";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

export function isReplyError(err: unknown): boolean {
  return err instanceof TelegramError && err.code === 400 && /repl|message_id_invalid/i.test(err.description);
}

export class SenderBase {
  protected readonly rateLog = new Map<string, number[]>();
  protected readonly recentSends = new Map<string, { signature: string; at: number }>();

  constructor(
    protected readonly config: Config,
    protected readonly api: Telegram,
    protected readonly store: Store,
    protected readonly getIdentity: () => BotIdentity,
  ) {}

  protected identity(): BotIdentity {
    return this.getIdentity();
  }

  protected checkRate(target: string): void {
    const now = Date.now();
    const list = (this.rateLog.get(target) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= this.config.ratePerMinute) {
      const oldest = list[0];
      const retryAfter = Math.max(1, Math.ceil((60_000 - (now - oldest)) / 1000));
      throw new ToolError(
        `Rate limit: ${this.config.ratePerMinute} messages/min to ${target} exceeded. Retry in ~${retryAfter}s.`,
      );
    }
    list.push(now);
    this.rateLog.set(target, list);
  }

  protected findConfiguredChat(raw: string): string | null {
    const value = raw.trim();
    for (const configured of this.config.chatIds) {
      if (configured === value) return configured;
      if (configured.startsWith("@") && normalizeUsername(configured) === normalizeUsername(value)) return configured;
    }
    return null;
  }

  resolveToolChatId(raw: string | number | undefined): string {
    if (raw === undefined || raw === null || String(raw).trim() === "") return this.config.chatIds[0];
    const value = String(raw).trim();
    const configured = this.findConfiguredChat(value);
    if (configured) return configured;
    if (/^\d+$/.test(value)) return value;
    throw new ToolError(
      `chat_id "${value}" is not configured (TG_CHAT_IDs: ${this.config.chatIds.join(", ")}) and is not a positive numeric user id (DM).`,
    );
  }

  protected async callApiWithFiles(
    method: string,
    params: Record<string, unknown>,
    files: Array<{ field: string; path: string }>,
  ): Promise<unknown> {
    if (files.length === 0) return this.api.call(method, params);
    const form = new FormData();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null) continue;
      if (typeof value === "string") form.append(key, value);
      else if (typeof value === "number" || typeof value === "boolean") form.append(key, String(value));
      else form.append(key, JSON.stringify(value));
    }
    for (const file of files) {
      const resolved = path.resolve(file.path);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        throw new ToolError(`File not found: ${resolved}`);
      }
      if (!stat.isFile()) throw new ToolError(`Not a file: ${resolved}`);
      if (stat.size > MAX_UPLOAD_BYTES) {
        throw new ToolError(`File ${path.basename(resolved)} is ${stat.size} bytes; Bot API cloud upload limit is 50 MB.`);
      }
      const data = await fs.promises.readFile(resolved);
      form.append(file.field, new Blob([data]), path.basename(resolved));
    }
    return this.api.callForm(method, form);
  }

  protected localFile(source: string): string | null {
    try {
      const resolved = path.resolve(source);
      if (fs.statSync(resolved).isFile()) return resolved;
    } catch {
      /* not a local path — treat as URL or file_id */
    }
    return null;
  }

  protected recordOutgoingResult(chatId: string | undefined, result: any, text: string | undefined): void {
    if (!result || typeof result !== "object" || !text?.trim()) return;
    if (Array.isArray(result)) {
      for (const item of result) this.recordOutgoingResult(chatId, item, text);
      return;
    }
    const messageId = Number(result.message_id ?? 0);
    if (!messageId) return;
    const resolvedChat = String(result.chat?.id ?? chatId ?? this.config.chatIds[0]);
    this.store.recordOutgoing({ chatId: resolvedChat, messageId, text });
    if (this.config.sessionId) this.store.touchEngaged(this.config.sessionId, resolvedChat);
  }

  protected rememberPollFromResult(result: any, fallbackChatId?: string): void {
    if (!result || typeof result !== "object") return;
    if (Array.isArray(result)) {
      for (const item of result) this.rememberPollFromResult(item, fallbackChatId);
      return;
    }
    if (result.poll?.id && result.message_id) {
      this.store.rememberPoll({
        pollId: String(result.poll.id),
        chatId: String(result.chat?.id ?? fallbackChatId ?? this.config.chatIds[0]),
        messageId: Number(result.message_id),
        question: String(result.poll.question ?? ""),
        type: String(result.poll.type ?? ""),
      });
      return;
    }
    if (result.id && Array.isArray(result.options) && typeof result.total_voter_count === "number") {
      this.store.recordPollState(result);
    }
  }
}
