import { normalizeUsername } from "./config.js";

export interface IncomingFile {
  kind: string;
  file_id: string;
  file_unique_id?: string;
  name?: string;
  mime_type?: string;
  size?: number;
}

export interface IncomingMessage {
  chat_id: string;
  message_id: number;
  from_id: number;
  from_username: string;
  date: number;
  text: string;
  files: IncomingFile[];
  reply_to: {
    message_id: number;
    from_id?: number;
    from_username?: string;
  } | null;
}

export interface ParseContext {
  botId: number;
  botUsername: string;
  chatId: string;
  command: string;
  peers: string[];
}

export type ParseResult =
  | { type: "message"; message: IncomingMessage }
  | { type: "ignore"; reason: string };

interface Entity {
  type: string;
  offset: number;
  length: number;
}

export function mentionedBotInCommand(
  text: string,
  entities: Entity[] | undefined,
  botUsername: string,
): { start: number; end: number } | null {
  const own = normalizeUsername(botUsername);
  for (const entity of entities ?? []) {
    if (entity.type !== "bot_command") continue;
    const raw = text.slice(entity.offset, entity.offset + entity.length);
    const match = /^\/([a-zA-Z0-9_]{1,32})@([a-zA-Z0-9_]+)$/.exec(raw);
    if (!match) continue;
    if (normalizeUsername(match[2]) === own) {
      return { start: entity.offset, end: entity.offset + entity.length };
    }
  }
  return null;
}

export function stripCommand(text: string, span: { start: number; end: number }): string {
  return (text.slice(0, span.start) + text.slice(span.end)).trim();
}

export function extractFiles(message: Record<string, any>): IncomingFile[] {
  const files: IncomingFile[] = [];
  const push = (kind: string, item: Record<string, any> | undefined, fallbackName?: string) => {
    if (!item?.file_id) return;
    files.push({
      kind,
      file_id: item.file_id,
      file_unique_id: item.file_unique_id,
      name: item.file_name ?? fallbackName,
      mime_type: item.mime_type,
      size: item.file_size,
    });
  };

  push("document", message.document);
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    push("photo", largest, "photo.jpg");
  }
  push("video", message.video);
  push("animation", message.animation);
  push("audio", message.audio);
  push("voice", message.voice);
  push("video_note", message.video_note);
  return files;
}

export function parseUpdate(update: { update_id?: number; message?: Record<string, any> }, ctx: ParseContext): ParseResult {
  const message = update.message;
  if (!message) return { type: "ignore", reason: "no message in update" };

  const chat = message.chat ?? {};
  const chatMatches =
    String(chat.id) === String(ctx.chatId) ||
    (ctx.chatId.startsWith("@") && normalizeUsername(chat.username ?? "") === normalizeUsername(ctx.chatId));
  if (!chatMatches) return { type: "ignore", reason: "message from another chat" };

  const from = message.from ?? {};
  if (!from.is_bot) return { type: "ignore", reason: "message from a human, not a bot" };
  if (from.id === ctx.botId) return { type: "ignore", reason: "own message" };

  const fromUsername = normalizeUsername(from.username ?? "");
  if (!fromUsername) return { type: "ignore", reason: "sender has no username" };
  if (ctx.peers.length > 0 && !ctx.peers.includes(fromUsername)) {
    return { type: "ignore", reason: `sender @${fromUsername} is not in TG_PEERS` };
  }

  const replyToRaw = message.reply_to_message;
  const replyToSelf = replyToRaw?.from?.id === ctx.botId;

  const rawText: string | undefined = typeof message.text === "string" ? message.text : undefined;
  const rawCaption: string | undefined = typeof message.caption === "string" ? message.caption : undefined;
  const baseText = rawText ?? rawCaption ?? "";
  const entities: Entity[] | undefined = rawText !== undefined ? message.entities : message.caption_entities;
  const commandSpan = mentionedBotInCommand(baseText, entities, ctx.botUsername);

  if (!commandSpan && !replyToSelf) {
    return { type: "ignore", reason: "not addressed to this bot (no command mention and not a reply)" };
  }

  const text = commandSpan ? stripCommand(baseText, commandSpan) : baseText.trim();

  return {
    type: "message",
    message: {
      chat_id: String(chat.id),
      message_id: Number(message.message_id),
      from_id: Number(from.id),
      from_username: fromUsername,
      date: Number(message.date ?? 0),
      text,
      files: extractFiles(message),
      reply_to: replyToRaw
        ? {
            message_id: Number(replyToRaw.message_id),
            from_id: replyToRaw.from?.id,
            from_username: replyToRaw.from?.username
              ? normalizeUsername(replyToRaw.from.username)
              : undefined,
          }
        : null,
    },
  };
}

export function isAddressedTo(ctx: ParseContext, message: Record<string, any>): boolean {
  return parseUpdate({ message }, ctx).type === "message";
}
