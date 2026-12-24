import fs from "node:fs";
import path from "node:path";
import { normalizeUsername, type Config, type SendArgs } from "./config.js";
import {
  MAX_MESSAGE_LENGTH,
  entityForPrefix,
  mentionPrefix,
  planCaption,
  planTextParts,
  type OutgoingPart,
} from "./compose.js";
import { parseUpdate, type IncomingMessage } from "./parser.js";
import { Store, type StoredMessage } from "./store.js";
import { Telegram, TelegramError } from "./telegram.js";

const MAX_CLOUD_FILE_BYTES = 20 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export interface BotIdentity {
  id: number;
  username: string;
}

function isReplyError(err: unknown): boolean {
  return err instanceof TelegramError && err.code === 400 && /repl|message_id_invalid/i.test(err.description);
}

function formatStored(msg: StoredMessage): Record<string, unknown> {
  return {
    seq: msg.seq,
    message_id: msg.message_id,
    from: msg.from_username,
    from_id: msg.from_id,
    date: msg.date,
    text: msg.text,
    files: msg.files,
    reply_to: msg.reply_to,
    received_at: new Date(msg.received_at).toISOString(),
  };
}

export class Runtime {
  readonly config: Config;
  readonly store: Store;
  readonly api: Telegram;
  private me: BotIdentity | null = null;
  private readyPromise: Promise<void> | null = null;
  private readonly abort = new AbortController();
  private rateLog = new Map<string, number[]>();

  constructor(config: Config) {
    this.config = config;
    this.store = new Store(config.stateDir);
    this.api = new Telegram(config.token);
  }

  get stateDir(): string {
    return this.config.stateDir;
  }

  ready(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.init().catch((err) => {
        this.readyPromise = null;
        throw err;
      });
    }
    return this.readyPromise;
  }

  private async init(): Promise<void> {
    const me = await this.api.getMe();
    if (!me.username) throw new ToolError("Telegram getMe returned no bot username");
    this.me = { id: me.id, username: normalizeUsername(me.username) };
    void this.pollLoop();
  }

  identity(): BotIdentity {
    if (!this.me) throw new ToolError("Runtime is not ready");
    return this.me;
  }

  private parseContext() {
    const me = this.identity();
    return {
      botId: me.id,
      botUsername: me.username,
      chatId: this.config.chatId,
      command: this.config.command,
      peers: this.config.peers,
    };
  }

  private async pollLoop(): Promise<void> {
    let backoff = 1000;
    const signal = this.abort.signal;
    while (!signal.aborted) {
      try {
        const owned = this.store.tryAcquireLease(this.config.ownerId, process.pid, this.config.leaseTtlMs);
        if (!owned) {
          await sleep(1500);
          continue;
        }
        const offset = Number(this.store.getState("update_offset") ?? 0);
        const updates = await this.api.getUpdates(offset, this.config.pollTimeoutSec, signal);
        this.store.heartbeatLease(this.config.ownerId);
        this.store.deleteState("poller_error");
        let nextOffset = offset;
        for (const update of updates) {
          nextOffset = Math.max(nextOffset, update.update_id + 1);
          this.ingestUpdate(update);
        }
        if (nextOffset !== offset) this.store.setState("update_offset", String(nextOffset));
        backoff = 1000;
      } catch (err: any) {
        if (signal.aborted) break;
        if (err?.name === "AbortError" || err?.name === "TimeoutError") continue;
        const message = this.safeError(err);
        this.store.setState("poller_error", JSON.stringify({ message, at: Date.now() }));
        process.stderr.write(`[agent-tg-team] poller error: ${message}\n`);
        await sleep(backoff);
        backoff = Math.min(10000, backoff * 2);
      }
    }
  }

  private ingestUpdate(update: { update_id?: number; message?: Record<string, any> }): void {
    const parsed = parseUpdate(update, this.parseContext());
    if (parsed.type !== "message") return;
    const seq = this.store.insertMessage(parsed.message);
    if (seq !== null) {
      process.stderr.write(
        `[agent-tg-team] incoming #${seq} from @${parsed.message.from_username} (${parsed.message.files.length} files)\n`,
      );
    }
  }

  private safeError(err: unknown): string {
    const raw = err instanceof Error ? err.message : String(err);
    return raw.split(this.config.token).join("***");
  }

  describeError(err: unknown): string {
    return this.safeError(err);
  }

  async stop(): Promise<void> {
    this.abort.abort();
    try {
      this.store.releaseLease(this.config.ownerId);
    } catch {
      /* ignore */
    }
  }

  private checkRate(target: string): void {
    const now = Date.now();
    const list = (this.rateLog.get(target) ?? []).filter((t) => now - t < 60_000);
    if (list.length >= this.config.ratePerMinute) {
      const oldest = list[0];
      const retryAfter = Math.max(1, Math.ceil((60_000 - (now - oldest)) / 1000));
      throw new ToolError(
        `Rate limit: ${this.config.ratePerMinute} messages/min to @${target} exceeded. Retry in ~${retryAfter}s.`,
      );
    }
    list.push(now);
    this.rateLog.set(target, list);
  }

  private async sendTextPart(
    target: string,
    part: OutgoingPart,
    replyTo?: number,
  ): Promise<number> {
    this.checkRate(target);
    const params: Record<string, unknown> = { chat_id: this.config.chatId, text: part.text };
    if (part.entities) params.entities = part.entities;
    if (!replyTo) {
      return (await this.api.sendMessage(params)).message_id;
    }
    params.reply_parameters = { message_id: replyTo };
    try {
      return (await this.api.sendMessage(params)).message_id;
    } catch (err) {
      if (!isReplyError(err)) throw err;
    }
    const fallbackParts = planTextParts({
      text: part.text,
      command: this.config.command,
      target,
      useReply: false,
      maxLen: this.config.maxTextLength,
    });
    let lastId = 0;
    for (const fallback of fallbackParts) {
      this.checkRate(target);
      const fallbackParams: Record<string, unknown> = {
        chat_id: this.config.chatId,
        text: fallback.text,
      };
      if (fallback.entities) fallbackParams.entities = fallback.entities;
      lastId = (await this.api.sendMessage(fallbackParams)).message_id;
    }
    return lastId;
  }

  private async sendDocumentPart(
    target: string,
    filePath: string,
    primary: { caption?: string; captionEntities?: OutgoingPart["entities"] },
    opts: { replyTo?: number; rawCaptionText?: string },
  ): Promise<number> {
    if (!opts.replyTo) {
      this.checkRate(target);
      const result = await this.api.sendDocument(this.config.chatId, filePath, {
        caption: primary.caption,
        captionEntities: primary.captionEntities,
      });
      return result.message_id;
    }
    this.checkRate(target);
    try {
      const result = await this.api.sendDocument(this.config.chatId, filePath, {
        caption: primary.caption,
        captionEntities: primary.captionEntities,
        replyTo: opts.replyTo,
      });
      return result.message_id;
    } catch (err) {
      if (!isReplyError(err)) throw err;
    }
    const fallback = planCaption({
      text: opts.rawCaptionText ?? "",
      command: this.config.command,
      target,
      useReply: false,
    });
    this.checkRate(target);
    const result = await this.api.sendDocument(this.config.chatId, filePath, {
      caption: fallback.caption,
      captionEntities: fallback.entities,
    });
    return result.message_id;
  }

  async send(args: SendArgs): Promise<Record<string, unknown>> {
    await this.ready();
    const target = normalizeUsername(args.to);
    if (!/^[a-z0-9_]{3,32}$/.test(target)) throw new ToolError(`Invalid bot username: ${args.to}`);
    if (this.config.peers.length > 0 && !this.config.peers.includes(target)) {
      throw new ToolError(`@${target} is not in TG_PEERS (${this.config.peers.join(", ")})`);
    }
    const text = (args.text ?? "").trim();
    const files = args.files ?? [];
    if (!text && files.length === 0) throw new ToolError("Provide non-empty text and/or files.");
    if (args.reply_to !== undefined && !Number.isInteger(args.reply_to)) {
      throw new ToolError("reply_to must be a Telegram message_id (integer).");
    }

    for (const file of files) {
      const resolved = path.resolve(file);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(resolved);
      } catch {
        throw new ToolError(`File not found: ${resolved}`);
      }
      if (!stat.isFile()) throw new ToolError(`Not a file: ${resolved}`);
      if (stat.size > MAX_UPLOAD_BYTES) {
        throw new ToolError(
          `File ${path.basename(resolved)} is ${stat.size} bytes; Bot API cloud upload limit is 50 MB.`,
        );
      }
    }

    let replyTo: number | undefined = args.reply_to;
    if (replyTo === undefined) {
      const latest = this.store.latestFromPeer(target);
      if (latest) replyTo = latest.message_id;
    }
    const useReply = replyTo !== undefined;
    const messageIds: number[] = [];
    let restText = text;

    if (files.length > 0) {
      const cap = planCaption({ text, command: this.config.command, target, useReply });
      restText = cap.rest;
      for (let i = 0; i < files.length; i++) {
        const filePath = path.resolve(files[i]);
        const prefix = mentionPrefix(this.config.command, target);
        let primary: { caption?: string; captionEntities?: OutgoingPart["entities"] };
        let rawCaptionText = "";
        if (i === 0) {
          primary = { caption: cap.caption, captionEntities: cap.entities };
          rawCaptionText = cap.part;
        } else if (useReply) {
          primary = {};
        } else {
          primary = { caption: prefix, captionEntities: entityForPrefix(prefix) };
        }
        const id = await this.sendDocumentPart(target, filePath, primary, {
          replyTo: useReply ? replyTo : undefined,
          rawCaptionText,
        });
        messageIds.push(id);
      }
    }

    if (restText) {
      const parts = planTextParts({
        text: restText,
        command: this.config.command,
        target,
        useReply,
        replyTo,
        maxLen: this.config.maxTextLength,
      });
      for (const part of parts) {
        const id = await this.sendTextPart(target, part, useReply ? replyTo : undefined);
        messageIds.push(id);
      }
    }

    return {
      sent: true,
      to: target,
      message_ids: messageIds,
      addressed_by: useReply ? "reply" : "command_mention",
    };
  }

  async inbox(args: {
    wait_seconds?: number;
    limit?: number;
    mark_read?: boolean;
  }): Promise<Record<string, unknown>> {
    await this.ready();
    const limit = Math.min(50, Math.max(1, Math.floor(args.limit ?? 20)));
    const waitSeconds = Math.min(this.config.maxWaitSec, Math.max(0, args.wait_seconds ?? 0));
    const markRead = args.mark_read ?? true;

    let messages: StoredMessage[];
    let timedOut = false;
    if (waitSeconds > 0) {
      const res = await this.store.waitForUnread(waitSeconds, limit);
      messages = res.messages;
      timedOut = res.timed_out;
    } else {
      messages = this.store.listUnread(limit);
    }
    if (markRead && messages.length > 0) {
      this.store.setCursor(messages[messages.length - 1].seq);
    }
    return {
      messages: messages.map(formatStored),
      count: messages.length,
      unread_remaining: this.store.unreadCount(),
      waited_seconds: waitSeconds,
      timed_out: timedOut,
    };
  }

  async history(args: { peer?: string; limit?: number; before_seq?: number }): Promise<Record<string, unknown>> {
    await this.ready();
    const limit = Math.min(100, Math.max(1, Math.floor(args.limit ?? 20)));
    const peer = args.peer ? normalizeUsername(args.peer) : undefined;
    const messages = this.store.history({ peer, limit, beforeSeq: args.before_seq });
    return { messages: messages.map(formatStored), count: messages.length };
  }

  async download(args: {
    file_id?: string;
    message_seq?: number;
    file_index?: number;
    dest?: string;
  }): Promise<Record<string, unknown>> {
    await this.ready();
    let fileId = args.file_id;
    let nameHint: string | undefined;
    if (!fileId && args.message_seq !== undefined) {
      const msg = this.store.findBySeq(args.message_seq);
      if (!msg) throw new ToolError(`No stored message with seq=${args.message_seq}`);
      const index = args.file_index ?? 0;
      const file = msg.files[index];
      if (!file) throw new ToolError(`Message #${args.message_seq} has no file at index ${index}`);
      fileId = file.file_id;
      nameHint = file.name;
    }
    if (!fileId) throw new ToolError("Provide file_id or message_seq.");

    const file = await this.api.getFile(fileId);
    if (!file.file_path) throw new ToolError("Telegram getFile returned no file_path");
    if (file.file_size && file.file_size > MAX_CLOUD_FILE_BYTES) {
      throw new ToolError(
        `File is ${file.file_size} bytes; cloud Bot API can download files up to 20 MB. Use a Local Bot API Server for larger files.`,
      );
    }
    const baseName = path.basename(nameHint || file.file_path) || `file-${Date.now()}`;
    let destPath: string;
    if (args.dest) {
      const resolved = path.resolve(args.dest);
      let isDir = args.dest.endsWith(path.sep);
      try {
        isDir = isDir || fs.statSync(resolved).isDirectory();
      } catch {
        /* not existing yet */
      }
      destPath = isDir ? path.join(resolved, baseName) : resolved;
    } else {
      const prefix = file.file_unique_id ? `${file.file_unique_id}-` : "";
      destPath = path.join(this.stateDir, "downloads", `${prefix}${baseName}`);
    }
    const size = await this.api.downloadFile(file.file_path, destPath);
    return { saved_to: destPath, size, name: baseName };
  }

  async whoami(): Promise<Record<string, unknown>> {
    await this.ready();
    const me = this.identity();
    const leaseOwner = this.store.leaseOwner();
    let pollerError: unknown = null;
    const rawError = this.store.getState("poller_error");
    if (rawError) {
      try {
        pollerError = JSON.parse(rawError);
      } catch {
        pollerError = rawError;
      }
    }
    return {
      agent: this.config.agentName || me.username,
      bot_id: me.id,
      username: me.username,
      chat_id: this.config.chatId,
      command: this.config.command,
      peers: this.config.peers.length > 0 ? this.config.peers : "any bot",
      unread: this.store.unreadCount(),
      poller: leaseOwner === this.config.ownerId ? "active" : "follower",
      poller_error: pollerError,
      state_dir: this.config.stateDir,
      limits: {
        wait_seconds_max: this.config.maxWaitSec,
        text_length: this.config.maxTextLength,
        upload_mb: 50,
        download_mb: 20,
        rate_per_minute: this.config.ratePerMinute,
      },
    };
  }
}

export type { IncomingMessage };
