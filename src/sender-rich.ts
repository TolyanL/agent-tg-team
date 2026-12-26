import {
  MEDIA_METHODS,
  buildPollParams,
  isChatScopedMethod,
  isDeniedApiMethod,
  summarizePoll,
  summarizePollAnswers,
  type MediaGroupType,
  type MediaKind,
  type PollArgs,
} from "./bot-api.js";
import { ToolError } from "./errors.js";
import type { Store } from "./store.js";
import { SenderBase } from "./sender-base.js";

export class SenderRich extends SenderBase {
  async apiCall(args: {
    method: string;
    params?: Record<string, unknown>;
    files?: Array<{ field: string; path: string }>;
  }): Promise<Record<string, unknown>> {
    const method = args.method.trim();
    if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(method)) throw new ToolError(`Invalid Bot API method name: ${args.method}`);
    if (isDeniedApiMethod(method)) {
      throw new ToolError(
        `Method ${method} is denied by this server because it conflicts with the background poller or kills the bot API session (denied: ${["getupdates", "setwebhook", "close", "logout"].join(", ")}).`,
      );
    }
    const params: Record<string, unknown> = { ...(args.params ?? {}) };
    if (params.chat_id === undefined && isChatScopedMethod(method)) params.chat_id = this.config.chatIds[0];
    const files = args.files ?? [];
    if (/^send/i.test(method)) this.checkRate(String(params.chat_id ?? "api"));
    const result = await this.callApiWithFiles(method, params, files);
    const chatId = String(params.chat_id ?? this.config.chatIds[0]);
    this.rememberPollFromResult(result, chatId);
    const apiText =
      typeof params.text === "string"
        ? params.text
        : typeof params.caption === "string"
          ? params.caption
          : typeof params.question === "string"
            ? `Poll: ${params.question}`
            : undefined;
    this.recordOutgoingResult(chatId, result, apiText);
    return { ok: true, method, result };
  }

  async sendPoll(args: PollArgs): Promise<Record<string, unknown>> {
    if (!args.question?.trim()) throw new ToolError("Poll question is required.");
    if (!Array.isArray(args.options) || args.options.length < 1 || args.options.length > 12) {
      throw new ToolError("Poll options must contain 1-12 items.");
    }
    const chatId = this.resolveToolChatId(args.chat_id);
    this.checkRate(String(chatId));
    const params = buildPollParams(args, chatId);
    const result: any = await this.api.call("sendPoll", params);
    this.rememberPollFromResult(result, chatId);
    this.recordOutgoingResult(chatId, result, `Poll: ${args.question}`);
    return {
      sent: true,
      message_id: result?.message_id,
      chat_id: chatId,
      poll_id: result?.poll?.id,
      question: result?.poll?.question,
      options: Array.isArray(result?.poll?.options) ? result.poll.options.map((o: any) => o.text) : undefined,
    };
  }

  async pollResults(args: {
    poll_id?: string;
    message_id?: number;
    chat_id?: string | number;
    stop?: boolean;
    include_answers?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!args.poll_id && args.message_id === undefined) {
      throw new ToolError("Provide poll_id (from tg_poll/tg_api sendPoll) or message_id (+ optional chat_id).");
    }
    let record = null as ReturnType<Store["findPoll"]>;
    if (args.poll_id) {
      record = this.store.findPoll({ pollId: args.poll_id });
    }
    if (!record && args.message_id !== undefined) {
      const chatId = this.resolveToolChatId(args.chat_id);
      record = this.store.findPoll({ messageId: args.message_id, chatId });
    }
    if (!record) {
      throw new ToolError(
        "Unknown poll: no stored poll matches this poll_id/message_id. Polls are tracked when created via tg_poll or tg_api sendPoll by this server; for a poll sent by the bot earlier, use tg_api {method:'stopPoll', params:{chat_id, message_id}} directly.",
      );
    }
    let state = record.state;
    if (args.stop) {
      if (!record.chat_id || !record.message_id) {
        throw new ToolError("Cannot stop this poll: chat_id/message_id unknown from its poll updates. Use tg_api stopPoll with chat_id and message_id explicitly.");
      }
      const chatId = this.resolveToolChatId(args.chat_id ?? record.chat_id);
      this.checkRate(String(chatId));
      const poll: any = await this.api.call("stopPoll", { chat_id: chatId, message_id: record.message_id });
      this.store.recordPollState(poll);
      record = this.store.findPoll({ pollId: record.poll_id }) ?? record;
      state = poll;
    }
    if (state) {
      const summary = summarizePoll(state);
      return {
        ...summary,
        message_id: record.message_id,
        chat_id: record.chat_id,
        created_at: record.created_at,
        answer_updates: record.answers.length,
        answers: args.include_answers ? record.answers : undefined,
      };
    }
    if (record.answers.length > 0) {
      const summary = summarizePollAnswers(record.poll_id, record.question, record.type, record.answers);
      return {
        ...summary,
        message_id: record.message_id,
        chat_id: record.chat_id,
        created_at: record.created_at,
        answer_updates: record.answers.length,
        answers: args.include_answers ? record.answers : undefined,
        note: "Counts computed from received poll_answer updates (non-anonymous polls; voters may change answers). Pass stop:true to close the poll and get the authoritative Telegram poll state, or wait for a poll update.",
      };
    }
    return {
      poll_id: record.poll_id,
      message_id: record.message_id,
      chat_id: record.chat_id,
      question: record.question,
      type: record.type,
      results: null,
      answer_updates: record.answers.length,
      note: "No poll results cached yet. Polls are anonymous by default (only aggregate results, no poll_answer updates). Call tg_poll_results with stop:true to close the poll and fetch current results via stopPoll, or wait for a poll update (e.g. after auto-close).",
    };
  }

  async sendMedia(args: {
    kind: MediaKind;
    source: string;
    caption?: string;
    parse_mode?: string;
    chat_id?: string | number;
    reply_to?: number;
    message_thread_id?: number;
    disable_notification?: boolean;
    protect_content?: boolean;
    has_spoiler?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!args.source?.trim()) throw new ToolError("Media source (local path, URL or file_id) is required.");
    const method = MEDIA_METHODS[args.kind];
    if (!method) throw new ToolError(`Unsupported media kind: ${args.kind}`);
    const chatId = this.resolveToolChatId(args.chat_id);
    this.checkRate(String(chatId));
    const params: Record<string, unknown> = { chat_id: chatId };
    if (args.caption !== undefined) params.caption = args.caption;
    if (args.parse_mode !== undefined) params.parse_mode = args.parse_mode;
    if (args.message_thread_id !== undefined) params.message_thread_id = args.message_thread_id;
    if (args.disable_notification !== undefined) params.disable_notification = args.disable_notification;
    if (args.protect_content !== undefined) params.protect_content = args.protect_content;
    if (args.has_spoiler !== undefined) params.has_spoiler = args.has_spoiler;
    if (args.reply_to !== undefined) params.reply_parameters = { message_id: args.reply_to };
    const local = this.localFile(args.source);
    let result: any;
    if (local) {
      result = await this.callApiWithFiles(method, params, [{ field: args.kind, path: local }]);
    } else {
      params[args.kind] = args.source;
      result = await this.api.call(method, params);
    }
    this.recordOutgoingResult(chatId, result, args.caption ?? `[${args.kind}] ${args.source}`);
    return { sent: true, kind: args.kind, message_id: result?.message_id, chat_id: chatId };
  }

  async sendMediaGroup(args: {
    items: Array<{
      type: MediaGroupType;
      source: string;
      caption?: string;
      parse_mode?: string;
      has_spoiler?: boolean;
    }>;
    chat_id?: string | number;
    reply_to?: number;
    message_thread_id?: number;
    disable_notification?: boolean;
    protect_content?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!Array.isArray(args.items) || args.items.length < 2 || args.items.length > 10) {
      throw new ToolError("Media group needs 2-10 items.");
    }
    const chatId = this.resolveToolChatId(args.chat_id);
    this.checkRate(String(chatId));
    const params: Record<string, unknown> = { chat_id: chatId };
    if (args.message_thread_id !== undefined) params.message_thread_id = args.message_thread_id;
    if (args.disable_notification !== undefined) params.disable_notification = args.disable_notification;
    if (args.protect_content !== undefined) params.protect_content = args.protect_content;
    if (args.reply_to !== undefined) params.reply_parameters = { message_id: args.reply_to };
    const files: Array<{ field: string; path: string }> = [];
    const media = args.items.map((item, index) => {
      if (!item.source?.trim()) throw new ToolError(`Item ${index}: source is required.`);
      const entry: Record<string, unknown> = { type: item.type };
      const local = this.localFile(item.source);
      if (local) {
        const field = `file${index}`;
        files.push({ field, path: local });
        entry.media = `attach://${field}`;
      } else {
        entry.media = item.source;
      }
      if (item.caption !== undefined) entry.caption = item.caption;
      if (item.parse_mode !== undefined) entry.parse_mode = item.parse_mode;
      if (item.has_spoiler !== undefined) entry.has_spoiler = item.has_spoiler;
      return entry;
    });
    params.media = media;
    const result: any = await this.callApiWithFiles("sendMediaGroup", params, files);
    const messages = Array.isArray(result) ? result : [result];
    messages.forEach((message: any, index: number) => {
      const item = args.items[index];
      this.recordOutgoingResult(chatId, message, item?.caption ?? `[${item?.type ?? "media"}]`);
    });
    return {
      sent: true,
      message_ids: messages.map((message) => message?.message_id),
      chat_id: chatId,
      items: args.items.length,
    };
  }
}
