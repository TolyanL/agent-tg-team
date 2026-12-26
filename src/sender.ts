import fs from "node:fs";
import path from "node:path";
import { normalizeUsername, type SendArgs } from "./config.js";
import {
  botPrefix,
  entityForPrefix,
  humanPrefix,
  planCaption,
  planTextParts,
  type AddressPrefix,
  type OutgoingPart,
} from "./compose.js";
import { ToolError } from "./errors.js";
import { isPrivateChatId } from "./format.js";
import type { StoredMessage } from "./store.js";
import { isReplyError, MAX_UPLOAD_BYTES } from "./sender-base.js";
import { SenderRich } from "./sender-rich.js";

export class MessageSender extends SenderRich {
  private async sendTextPart(
    targetKey: string,
    chatId: string,
    part: OutgoingPart,
    prefix: AddressPrefix | null,
    replyTo?: number,
  ): Promise<number> {
    this.checkRate(targetKey);
    const params: Record<string, unknown> = { chat_id: chatId, text: part.text };
    if (part.entities) params.entities = part.entities;
    if (!replyTo) {
      const sent = await this.api.sendMessage(params);
      this.recordOutgoingResult(chatId, sent, part.text);
      return sent.message_id;
    }
    params.reply_parameters = { message_id: replyTo };
    try {
      const sent = await this.api.sendMessage(params);
      this.recordOutgoingResult(chatId, sent, part.text);
      return sent.message_id;
    } catch (err) {
      if (!isReplyError(err)) throw err;
    }
    const fallbackParts = planTextParts({
      text: part.text,
      useReply: false,
      prefix,
      maxLen: this.config.maxTextLength,
    });
    let lastId = 0;
    for (const fallback of fallbackParts) {
      this.checkRate(targetKey);
      const fallbackParams: Record<string, unknown> = {
        chat_id: chatId,
        text: fallback.text,
      };
      if (fallback.entities) fallbackParams.entities = fallback.entities;
      const sent = await this.api.sendMessage(fallbackParams);
      this.recordOutgoingResult(chatId, sent, fallback.text);
      lastId = sent.message_id;
    }
    return lastId;
  }

  private async sendDocumentPart(
    targetKey: string,
    chatId: string,
    filePath: string,
    primary: { caption?: string; captionEntities?: OutgoingPart["entities"] },
    opts: { replyTo?: number; rawCaptionText?: string; prefix: AddressPrefix | null },
  ): Promise<number> {
    const docText = primary.caption ?? `[file] ${path.basename(filePath)}`;
    if (!opts.replyTo) {
      this.checkRate(targetKey);
      const result = await this.api.sendDocument(chatId, filePath, {
        caption: primary.caption,
        captionEntities: primary.captionEntities,
      });
      this.recordOutgoingResult(chatId, result, docText);
      return result.message_id;
    }
    this.checkRate(targetKey);
    try {
      const result = await this.api.sendDocument(chatId, filePath, {
        caption: primary.caption,
        captionEntities: primary.captionEntities,
        replyTo: opts.replyTo,
      });
      this.recordOutgoingResult(chatId, result, docText);
      return result.message_id;
    } catch (err) {
      if (!isReplyError(err)) throw err;
    }
    const fallback = planCaption({
      text: opts.rawCaptionText ?? "",
      useReply: false,
      prefix: opts.prefix,
    });
    this.checkRate(targetKey);
    const result = await this.api.sendDocument(chatId, filePath, {
      caption: fallback.caption,
      captionEntities: fallback.entities,
    });
    this.recordOutgoingResult(chatId, result, fallback.caption ?? docText);
    return result.message_id;
  }

  async send(args: SendArgs): Promise<Record<string, unknown>> {
    const me = this.identity();
    const toRaw = (args.to ?? "").trim();
    const isBroadcast = !toRaw || ["group", "chat", "all", "*"].includes(toRaw.toLowerCase());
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

    let recipientKind: "group" | "bot" | "human" = "group";
    let username: string | undefined;
    let userId: number | undefined;
    let latest: StoredMessage | null = null;
    let targetKey = "group";

    if (!isBroadcast) {
      if (/^-?\d+$/.test(toRaw)) {
        userId = Number(toRaw);
        if (userId === me.id) throw new ToolError("Cannot send to self.");
        latest = this.store.latestFromSender({ id: userId });
        if (!latest) {
          // A DM can be started with just a numeric user id when no history exists yet.
          recipientKind = "human";
          targetKey = `id:${userId}`;
        } else {
          recipientKind = latest.from_is_bot ? "bot" : "human";
          username = latest.from_username || undefined;
          targetKey = username ?? `id:${userId}`;
        }
      } else {
        username = normalizeUsername(toRaw);
        if (!/^[a-z0-9_]{3,32}$/.test(username)) throw new ToolError(`Invalid recipient username: ${toRaw}`);
        if (username === me.username) throw new ToolError("Cannot send to self.");
        latest = this.store.latestFromSender({ username });
        const looksLikeBot = latest ? latest.from_is_bot : username.endsWith("bot") || this.config.peers.includes(username);
        recipientKind = looksLikeBot ? "bot" : "human";
        targetKey = username;
      }
    }

    if (recipientKind === "bot") {
      if (this.config.peers.length > 0 && (!username || !this.config.peers.includes(username))) {
        throw new ToolError(`@${username ?? userId} is not in TG_PEERS (${this.config.peers.join(", ")})`);
      }
      if (!username) throw new ToolError("Bot recipient has no username; cannot address it.");
    }

    const dmAlias = new Set(["dm", "private", "pm"]);
    const explicitRaw = args.chat_id !== undefined && args.chat_id !== null ? String(args.chat_id).trim() : "";
    let explicitDm = Boolean(explicitRaw) && dmAlias.has(explicitRaw.toLowerCase());
    let explicitChat: string | undefined;

    if (explicitRaw && !explicitDm) {
      const configured = this.findConfiguredChat(explicitRaw);
      if (configured) {
        explicitChat = configured;
      } else if (recipientKind !== "group") {
        const explicitNorm = explicitRaw.startsWith("@") ? normalizeUsername(explicitRaw) : explicitRaw;
        const matchesBotDm = recipientKind === "bot" && Boolean(username) && explicitNorm === username;
        const numeric = /^\d+$/.test(explicitRaw) ? Number(explicitRaw) : undefined;
        const matchesHumanDm =
          recipientKind === "human" &&
          numeric !== undefined &&
          (numeric === userId ||
            numeric === latest?.from_id ||
            numeric === Number(latest?.chat_id));
        if (matchesBotDm) {
          explicitDm = true;
          explicitChat = `@${username}`;
        } else if (matchesHumanDm) {
          explicitDm = true;
          explicitChat = String(numeric);
        }
      }
      if (!explicitChat && !explicitDm) {
        throw new ToolError(
          `chat_id "${explicitRaw}" is not configured (TG_CHAT_IDs: ${this.config.chatIds.join(", ")}) and is not a DM address for this recipient.`,
        );
      }
    }
    if (explicitDm && recipientKind === "group") {
      throw new ToolError('chat_id="dm" requires a recipient in `to` (a bot or human).');
    }

    let destinationChatId: string | undefined = explicitChat;
    let dmMode = explicitDm || (explicitChat ? isPrivateChatId(explicitChat) : false);

    if (!destinationChatId && !explicitDm && !explicitChat && recipientKind !== "group" && latest) {
      if (isPrivateChatId(latest.chat_id)) {
        dmMode = true;
        destinationChatId = recipientKind === "bot" ? `@${username}` : latest.chat_id;
      } else {
        destinationChatId = latest.chat_id;
      }
    }

    if (!destinationChatId) {
      if (explicitDm) {
        if (recipientKind === "bot" && username) {
          destinationChatId = `@${username}`;
        } else if (recipientKind === "human") {
          const dmId = userId ?? latest?.from_id ?? (latest && isPrivateChatId(latest.chat_id) ? Number(latest.chat_id) : undefined);
          if (!dmId) {
            throw new ToolError("DM to this human requires their numeric Telegram user id or an existing private chat.");
          }
          destinationChatId = String(dmId);
        } else {
          throw new ToolError('chat_id="dm" requires a recipient in `to` (a bot or human).');
        }
      } else {
        destinationChatId = this.config.chatIds[0];
      }
    }

    const dedupeKey = `${destinationChatId}:${targetKey}`;
    const signature = JSON.stringify({
      text: text.replace(/\s+/g, " ").toLowerCase(),
      files: files.map((file) => path.resolve(file)),
    });
    if (this.config.sendDedupeSec > 0) {
      const previous = this.recentSends.get(dedupeKey);
      if (previous && previous.signature === signature && Date.now() - previous.at < this.config.sendDedupeSec * 1000) {
        throw new ToolError(
          `Duplicate message suppressed: the same text/files were already sent to this chat within ${this.config.sendDedupeSec}s. Stay silent instead of repeating.`,
        );
      }
    }

    let replyTo: number | undefined = args.reply_to;
    if (replyTo === undefined && !explicitDm && !explicitChat && recipientKind !== "group" && latest) {
      replyTo = latest.message_id;
    }
    const useReply = replyTo !== undefined;

    let prefix: AddressPrefix | null = null;
    if (recipientKind === "bot") {
      if (!dmMode) prefix = botPrefix(this.config.command, username!);
    } else if (recipientKind === "human") {
      if (!dmMode) {
        if (!username && !useReply) throw new ToolError("Human recipient has no username; provide reply_to or chat_id=\"dm\" with numeric id.");
        prefix = username ? humanPrefix(username) : null;
      }
    }

    const messageIds: number[] = [];
    let restText = text;

    if (files.length > 0) {
      const cap = planCaption({ text, useReply, prefix });
      restText = cap.rest;
      for (let i = 0; i < files.length; i++) {
        const filePath = path.resolve(files[i]);
        let primary: { caption?: string; captionEntities?: OutgoingPart["entities"] };
        let rawCaptionText = "";
        if (i === 0) {
          primary = { caption: cap.caption, captionEntities: cap.entities };
          rawCaptionText = cap.part;
        } else if (useReply || !prefix) {
          primary = {};
        } else {
          primary = { caption: prefix.text, captionEntities: entityForPrefix(prefix) };
        }
        const id = await this.sendDocumentPart(targetKey, destinationChatId, filePath, primary, {
          replyTo: useReply ? replyTo : undefined,
          rawCaptionText,
          prefix,
        });
        messageIds.push(id);
      }
    }

    if (restText) {
      const parts = planTextParts({
        text: restText,
        useReply,
        replyTo,
        prefix,
        maxLen: this.config.maxTextLength,
      });
      for (const part of parts) {
        const id = await this.sendTextPart(targetKey, destinationChatId, part, prefix, useReply ? replyTo : undefined);
        messageIds.push(id);
      }
    }

    this.recentSends.set(dedupeKey, { signature, at: Date.now() });

    return {
      sent: true,
      to: targetKey,
      recipient_kind: recipientKind,
      chat_id: destinationChatId,
      direct_message: dmMode,
      message_ids: messageIds,
      addressed_by: dmMode
        ? "direct_message"
        : useReply
          ? "reply"
          : prefix
            ? prefix.entityType === "bot_command"
              ? "command_mention"
              : "mention"
            : "group_broadcast",
    };
  }
}
