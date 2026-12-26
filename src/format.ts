import type { StoredMessage } from "./store.js";

export interface BotIdentity {
  id: number;
  username: string;
  canReadAllGroupMessages: boolean;
}

export function isPrivateChatId(chatId: string): boolean {
  return /^\d+$/.test(chatId);
}

export function describeChat(msg: StoredMessage): Record<string, unknown> {
  const privateChat = msg.chat_type === "private" || (!msg.chat_type && isPrivateChatId(msg.chat_id));
  const kind = privateChat ? "dm" : msg.chat_type === "channel" ? "channel" : "group";
  return {
    id: msg.chat_id,
    kind,
    type: msg.chat_type || (privateChat ? "private" : "group"),
    title: msg.chat_title || null,
    username: msg.chat_username || null,
  };
}

export function formatStored(msg: StoredMessage): Record<string, unknown> {
  return {
    seq: msg.seq,
    message_id: msg.message_id,
    chat: describeChat(msg),
    from: {
      id: msg.from_id,
      username: msg.from_username || null,
      first_name: msg.from_first_name || null,
      is_bot: msg.from_is_bot,
      is_owner: msg.is_owner,
    },
    addressed_to_me: msg.addressed_to_me,
    date: msg.date,
    text: msg.text,
    files: msg.files,
    reply_to: msg.reply_to,
    received_at: new Date(msg.received_at).toISOString(),
  };
}

export function formatHeader(msg: StoredMessage): Record<string, unknown> {
  return {
    seq: msg.seq,
    message_id: msg.message_id,
    chat: describeChat(msg),
    from: {
      id: msg.from_id,
      username: msg.from_username || null,
      first_name: msg.from_first_name || null,
      is_bot: msg.from_is_bot,
      is_owner: msg.is_owner,
    },
    addressed_to_me: msg.addressed_to_me,
    attachments: msg.files.map((f) => ({ kind: f.kind, name: f.name, size: f.size, mime_type: f.mime_type })),
    attachments_count: msg.files.length,
    has_reply: Boolean(msg.reply_to),
    reply_from: msg.reply_to?.from_username || msg.reply_to?.from_first_name || null,
  };
}

