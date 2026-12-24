import { normalizeUsername } from "./config.js";

export const MAX_MESSAGE_LENGTH = 4096;
export const MAX_CAPTION_LENGTH = 1024;

export interface OutgoingPart {
  text: string;
  entities?: Array<{ type: "bot_command"; offset: number; length: number }>;
  replyTo?: number;
}

export function mentionPrefix(command: string, target: string): string {
  return `/${command}@${normalizeUsername(target)}`;
}

export function entityForPrefix(prefix: string): OutgoingPart["entities"] {
  return [{ type: "bot_command", offset: 0, length: prefix.length }];
}

function safeCut(text: string, maxLen: number): number {
  if (text.length <= maxLen) return text.length;
  let cut = maxLen;
  const nl = text.lastIndexOf("\n", maxLen);
  if (nl > maxLen * 0.5) cut = nl;
  else {
    const sp = text.lastIndexOf(" ", maxLen);
    if (sp > maxLen * 0.5) cut = sp;
  }
  if (cut > 0) {
    const code = text.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  return Math.max(1, cut);
}

export function splitText(text: string, maxLen: number): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxLen) {
    const cut = safeCut(rest, maxLen);
    const head = rest.slice(0, cut).trimEnd();
    if (head) chunks.push(head);
    rest = rest.slice(cut).trimStart();
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

export function planTextParts(opts: {
  text: string;
  command: string;
  target: string;
  useReply: boolean;
  replyTo?: number;
  maxLen?: number;
}): OutgoingPart[] {
  const maxLen = opts.maxLen ?? MAX_MESSAGE_LENGTH;
  const text = opts.text.trim();
  if (!text) return [];
  if (opts.useReply) {
    return splitText(text, maxLen).map((chunk) => ({ text: chunk, replyTo: opts.replyTo }));
  }
  const prefix = mentionPrefix(opts.command, opts.target);
  const budget = Math.max(200, maxLen - prefix.length - 1);
  return splitText(text, budget).map((chunk) => ({
    text: `${prefix} ${chunk}`,
    entities: entityForPrefix(prefix),
  }));
}

export function takeCaptionText(text: string, budget: number): { part: string; rest: string } {
  if (!text) return { part: "", rest: "" };
  if (budget <= 0) return { part: "", rest: text };
  if (text.length <= budget) return { part: text, rest: "" };
  const cut = safeCut(text, budget);
  return { part: text.slice(0, cut).trimEnd(), rest: text.slice(cut).trimStart() };
}

export function planCaption(opts: {
  text: string;
  command: string;
  target: string;
  useReply: boolean;
}): { caption?: string; entities?: OutgoingPart["entities"]; rest: string; part: string } {
  const text = opts.text.trim();
  if (opts.useReply) {
    const { part, rest } = takeCaptionText(text, MAX_CAPTION_LENGTH);
    return { caption: part || undefined, rest, part };
  }
  const prefix = mentionPrefix(opts.command, opts.target);
  const budget = MAX_CAPTION_LENGTH - prefix.length - 1;
  const { part, rest } = takeCaptionText(text, budget);
  const caption = part ? `${prefix} ${part}` : prefix;
  return { caption, entities: entityForPrefix(prefix), rest, part };
}
