export const DENIED_API_METHODS = ["getupdates", "setwebhook", "close", "logout"];
const DENIED = new Set(DENIED_API_METHODS);

export const MEDIA_METHODS = {
  photo: "sendPhoto",
  video: "sendVideo",
  audio: "sendAudio",
  voice: "sendVoice",
  animation: "sendAnimation",
  sticker: "sendSticker",
  video_note: "sendVideoNote",
  document: "sendDocument",
} as const;

export type MediaKind = keyof typeof MEDIA_METHODS;
export const MEDIA_KINDS = Object.keys(MEDIA_METHODS) as MediaKind[];
export const MEDIA_GROUP_TYPES = ["photo", "video", "audio", "document"] as const;
export type MediaGroupType = (typeof MEDIA_GROUP_TYPES)[number];

export function isDeniedApiMethod(method: string): boolean {
  return DENIED.has(method.trim().toLowerCase());
}

export function isChatScopedMethod(method: string): boolean {
  return /^(send|editMessage|deleteMessage|deleteMessages|pinChatMessage|unpinChatMessage|unpinAll|forwardMessage|forwardMessages|copyMessage|copyMessages|stopPoll|setMessageReaction|createForumTopic|editForumTopic|deleteForumTopic|closeForumTopic|reopenForumTopic)/i.test(
    method.trim(),
  );
}

export interface PollArgs {
  chat_id?: string | number;
  question: string;
  options: string[];
  type?: "regular" | "quiz";
  is_anonymous?: boolean;
  allows_multiple_answers?: boolean;
  allows_revoting?: boolean;
  shuffle_options?: boolean;
  allow_adding_options?: boolean;
  hide_results_until_closes?: boolean;
  correct_option_ids?: number[];
  explanation?: string;
  explanation_parse_mode?: string;
  description?: string;
  open_period?: number;
  close_date?: number;
  is_closed?: boolean;
  disable_notification?: boolean;
  protect_content?: boolean;
  reply_to?: number;
  message_thread_id?: number;
}

const POLL_PASSTHROUGH = [
  "type",
  "is_anonymous",
  "allows_multiple_answers",
  "allows_revoting",
  "shuffle_options",
  "allow_adding_options",
  "hide_results_until_closes",
  "correct_option_ids",
  "explanation",
  "explanation_parse_mode",
  "description",
  "open_period",
  "close_date",
  "is_closed",
  "disable_notification",
  "protect_content",
  "message_thread_id",
] as const;

export function buildPollParams(args: PollArgs, chatId: string): Record<string, unknown> {
  const params: Record<string, unknown> = {
    chat_id: chatId,
    question: args.question,
    options: args.options.map((text) => ({ text })),
  };
  for (const key of POLL_PASSTHROUGH) {
    if (args[key] !== undefined) params[key] = args[key];
  }
  if (args.reply_to !== undefined) params.reply_parameters = { message_id: args.reply_to };
  return params;
}
