import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Store, type StoredMessage } from "./store.js";
import { effectiveWatchFilter, matchesWatchFilter, type WatchFilter } from "./watch-filter.js";

export interface Watch {
  name: string;
  dbPath: string;
  filter: WatchFilter;
}

export interface NoiseFilterConfig {
  enabled?: boolean;
  provider?: string;
  model?: string;
  threshold?: number;
  fallback?: "notify" | "skip";
  contextMessages?: number;
  timeoutMs?: number;
}

export interface RoutingConfig {
  enabled?: boolean;
  defaultSession?: string;
  hintTriggerTurn?: boolean;
  engagedTtlMinutes?: number;
  descriptions?: Record<string, string>;
}

export interface TeamConfig {
  projects?: string[];
  watch?: boolean;
  filter?: "all" | "relevant" | "owner" | "addressed" | "off";
  noiseFilter?: NoiseFilterConfig;
  routing?: RoutingConfig;
  mcp?: Record<string, any>;
}

export interface NormalizedNoiseConfig {
  enabled: boolean;
  provider?: string;
  model?: string;
  threshold: number;
  fallback: "notify" | "skip";
  contextMessages: number;
  timeoutMs: number;
}

export interface NormalizedRoutingConfig {
  enabled: boolean;
  defaultSession?: string;
  hintTriggerTurn: boolean;
  engagedTtlMs: number;
  descriptions: Record<string, string>;
}

export interface LiveSession {
  session_id: string;
  pid: number;
  cwd: string;
  project: string;
  label: string;
  description: string;
  busy: boolean;
  last_active_at: number;
  heartbeat_at: number;
}

export const TICK_MS = 1500;
export const SERVER_NAME = "tg_team";
export const SESSION_TTL_MS = 15000;
export const ROUTER_LEASE_TTL_MS = 15000;

export function expand(value: string): string {
  return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, key) => process.env[key] ?? "");
}

export function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function loadTeamConfig(): TeamConfig | null {
  return readJson(join(homedir(), ".pi", "agent", "tg-team.json")) as TeamConfig | null;
}

export function projectAllowed(cwd: string, projects: unknown): boolean {
  if (!Array.isArray(projects)) return false;
  const target = resolve(cwd);
  return projects.some((p) => typeof p === "string" && (p === "*" || resolve(p) === target));
}

export function watchFor(name: string, server: Record<string, any>, filter: WatchFilter): Watch | null {
  const env = server.env ?? {};
  const flag = expand(String(env.TG_WATCH ?? "")).trim().toLowerCase();
  if (["0", "false", "no", "off"].includes(flag)) return null;
  const token = expand(String(env.TG_BOT_TOKEN ?? "")).trim();
  const chatId = expand(String(env.TG_CHAT_IDS ?? env.TG_CHAT_ID ?? "")).trim();
  if (!token || !chatId) return null;
  const tokenKey = createHash("sha256").update(token).digest("hex").slice(0, 16);
  const stateRoot =
    expand(String(env.TG_STATE_DIR ?? "")).trim() ||
    join(
      expand(String(env.XDG_STATE_HOME ?? "")) ||
        process.env.XDG_STATE_HOME ||
        join(expand(String(env.HOME ?? "")) || homedir(), ".local", "state"),
      "agent-tg-team",
    );
  return { name, dbPath: join(stateRoot, tokenKey, "state.sqlite"), filter };
}

export function describeChatMsg(msg: StoredMessage): string {
  const privateChat = msg.chat_type === "private" || (!msg.chat_type && /^\d+$/.test(msg.chat_id));
  if (privateChat) return "DM";
  const title = msg.chat_title ? ` «${msg.chat_title}»` : "";
  return `group${title}`;
}

export function describeSenderMsg(msg: StoredMessage): string {
  const name = msg.from_first_name || msg.from_username || `id:${msg.from_id}`;
  const handle = msg.from_username && msg.from_username !== name ? ` (@${msg.from_username})` : "";
  const tags = [msg.is_owner ? "OWNER" : "not-owner", msg.from_is_bot ? "bot" : "human"];
  return `${name}${handle} [${tags.join(", ")}]`;
}

export function preview(text: string, limit = 200): string {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

export function isMainSession(ctx: any): boolean {
  const file = ctx?.sessionManager?.getSessionFile?.();
  if (!file) return false;
  const parentDir = basename(dirname(file));
  return parentDir.startsWith("--");
}

export function normalizeNoiseConfig(raw: NoiseFilterConfig | undefined): NormalizedNoiseConfig {
  const threshold = typeof raw?.threshold === "number" && raw.threshold >= 0 && raw.threshold <= 1 ? raw.threshold : 0.5;
  const contextMessages = Math.max(0, Math.min(30, Math.floor(raw?.contextMessages ?? 10)));
  const timeoutMs = Math.max(1000, Math.min(30000, Math.floor(raw?.timeoutMs ?? 8000)));
  return {
    enabled: raw?.enabled === true,
    provider: raw?.provider ? String(raw.provider) : undefined,
    model: raw?.model ? String(raw.model) : undefined,
    threshold,
    fallback: raw?.fallback === "skip" ? "skip" : "notify",
    contextMessages,
    timeoutMs,
  };
}

export function normalizeRoutingConfig(raw: RoutingConfig | undefined): NormalizedRoutingConfig {
  return {
    enabled: raw?.enabled !== false,
    defaultSession: raw?.defaultSession ? String(raw.defaultSession) : undefined,
    hintTriggerTurn: raw?.hintTriggerTurn !== false,
    engagedTtlMs: Math.max(1, Math.min(1440, Math.floor(raw?.engagedTtlMinutes ?? 120))) * 60000,
    descriptions: raw?.descriptions && typeof raw.descriptions === "object" ? { ...raw.descriptions } : {},
  };
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export function formatNotifyLine(msg: StoredMessage): string {
  let attachments = "";
  if (msg.files.length > 0) {
    const list = msg.files
      .map((file, index) => {
        const size = file.size ? `, ${Math.max(1, Math.round(file.size / 1024))} KB` : "";
        return `#${index} ${file.kind || "file"}${file.name ? ` ${file.name}` : ""}${size}`;
      })
      .join("; ");
    attachments = ` [ATTACHMENTS: ${list}. Fetch with tg_download({message_seq: ${msg.seq}, file_index: i}) then read the saved path]`;
  }
  const text = preview(msg.text) || (attachments ? "(no text)" : "[empty message]");
  let reply = "";
  if (msg.reply_to?.message_id) {
    const who = msg.reply_to.from_username
      ? `@${msg.reply_to.from_username}`
      : msg.reply_to.from_first_name || msg.reply_to.from_id || "someone";
    const replied = preview(msg.reply_to.text ?? "", 120) || `[${(msg.reply_to.files ?? []).length} file(s)]`;
    reply = ` (replying to ${who}: ${replied})`;
  }
  return `- seq ${msg.seq} msg_id ${msg.message_id} [${describeChatMsg(msg)}] from ${describeSenderMsg(msg)}: ${text}${attachments}${reply}`;
}

export function hintText(msg: StoredMessage, entry: any): string {
  const files = msg.files.length
    ? `${msg.files.length} (${msg.files.map((f) => f.kind || "file").join(", ")})`
    : "0";
  const conf = entry.confidence !== null && entry.confidence !== undefined ? ` (confidence ${Number(entry.confidence).toFixed(2)})` : "";
  return (
    `[tg_team hint] There is an unread Telegram message (seq: ${msg.seq}, message_id: ${msg.message_id}).\n` +
    `Chat: ${describeChatMsg(msg)}; from: ${describeSenderMsg(msg)}; attachments: ${files}; has reply context: ${msg.reply_to ? "yes" : "no"}.\n` +
    `Jev selected this session${conf}. Message text is hidden.\n` +
    `Is it relevant to your current task (or from the owner / a continuation of a conversation with you)? ` +
    `If yes — call tg_accept({seq: ${msg.seq}}) to reveal the text and attachments. If not — tg_ignore({seq: ${msg.seq}}) or do nothing. ` +
    `Do not read messages just out of curiosity.`
  );
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error(`classifier timeout after ${ms}ms`)), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

export function readCommandCodeKey(): string | null {
  const envKey = process.env.COMMAND_CODE_API_KEY?.trim();
  if (envKey) return envKey;
  const candidates = [
    join(homedir(), ".pi", "agent", "auth.json"),
    join(homedir(), ".commandcode", "auth.json"),
  ];
  for (const file of candidates) {
    const data = readJson(file);
    if (!data) continue;
    if (file.endsWith(".pi/agent/auth.json")) {
      const entry = data?.commandcode;
      const key = entry?.key ?? entry?.apiKey ?? entry?.token;
      if (typeof key === "string" && key.trim()) return key.trim();
    } else {
      const key = data?.apiKey ?? data?.key ?? data?.token;
      if (typeof key === "string" && key.trim()) return key.trim();
    }
  }
  return null;
}

function commandCodeZdrEnabled(): boolean {
  const envFlag = (process.env.CMD_ZDR ?? process.env.COMMANDCODE_ZDR ?? "").trim();
  if (envFlag === "1" || envFlag.toLowerCase() === "true") return true;
  const settings = readJson(join(homedir(), ".pi", "agent", "settings.json"));
  return settings?.commandcode?.enableZDR === true;
}

export async function classifyDirectJev(
  model: any,
  context: { state: Record<string, unknown>; questions: Record<string, any> },
): Promise<any> {
  const key = readCommandCodeKey();
  if (!key) throw new Error("Command Code API key not found (COMMAND_CODE_API_KEY / ~/.pi/agent/auth.json commandcode.key)");
  const wireQuestions = Object.fromEntries(
    Object.entries(context.questions).map(([id, question]) => [
      id,
      question?.type === "bool" ? { ...question, type: "noul" } : question,
    ]),
  );
  const modelId = String(model?.id || model?.model || "typesafe/jev");
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };
  if (commandCodeZdrEnabled()) headers["x-cmd-zdr"] = "1";
  const response = await fetch("https://api.commandcode.ai/provider/v1/systemone", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: modelId, state: context.state, questions: wireQuestions }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Command Code Jev HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  const data: any = await response.json();
  const rawAnswers = data?.answers ?? {};
  const answers: Record<string, any> = {};
  for (const [id, question] of Object.entries(context.questions)) {
    const answer: any = rawAnswers[id];
    if (question?.type === "bool") {
      answers[id] = { type: "bool", probability: Number(answer?.noul ?? 0) };
    } else if (question?.type === "choice") {
      answers[id] = {
        type: "choice",
        choice: String(answer?.choice ?? ""),
        probabilities: answer?.probabilities ?? {},
        confidence: Number(answer?.confidence ?? 0),
      };
    } else if (question?.type === "score") {
      answers[id] = { type: "score", score: Number(answer?.score ?? 0), confidence: Number(answer?.confidence ?? 0) };
    }
  }
  return {
    stopReason: "stop",
    answers,
    usage: data?.usage,
    provider: model?.provider ?? "commandcode",
    model: modelId,
  };
}

export async function classifyWith(model: any, ctx: any, context: any): Promise<any> {
  if (model?.direct) return classifyDirectJev(model, context);
  return ctx.modelRegistry.classify(model, context);
}

export async function resolveClassifier(
  ctx: any,
  cfg: NormalizedNoiseConfig,
): Promise<{ model: any; status: Record<string, unknown> }> {
  if (!cfg.enabled) {
    return { model: null, status: { enabled: false, active: false, reason: "noiseFilter.enabled is false" } };
  }
  const registry = ctx?.modelRegistry;
  const directFallback = (): { model: any; status: Record<string, unknown> } | null => {
    const key = readCommandCodeKey();
    if (!key) return null;
    const directId = cfg.model || "typesafe/jev";
    return {
      model: { provider: "commandcode", id: directId, name: "TypeSafe Jev (Command Code direct HTTP)", direct: true },
      status: {
        enabled: true,
        active: true,
        provider: "commandcode",
        model: directId,
        source: "direct-http",
        available: [`commandcode/${directId}`],
        threshold: cfg.threshold,
        fallback: cfg.fallback,
        context_messages: cfg.contextMessages,
      },
    };
  };
  if (!registry?.getAvailableOfType || !registry?.classify) {
    return directFallback() ?? { model: null, status: { enabled: true, active: false, reason: "ctx.modelRegistry.classify is unavailable and no Command Code key" } };
  }
  try {
    const availableRaw = await registry.getAvailableOfType("classifier");
    const available = Array.isArray(availableRaw) ? availableRaw : [];
    const label = (m: any) => `${m?.provider ?? m?.providerId ?? "?"}/${m?.id ?? m?.model ?? "?"}`;
    const modelProvider = (m: any) => String(m?.provider ?? m?.providerId ?? "");
    const modelId = (m: any) => String(m?.id ?? m?.model ?? "");
    let chosen: any = null;
    if (cfg.provider && cfg.model) {
      chosen =
        available.find((m) => modelProvider(m) === cfg.provider && modelId(m) === cfg.model) ??
        registry.getModelOfType?.("classifier", cfg.provider, cfg.model) ??
        null;
    } else if (cfg.provider) {
      chosen = available.find((m) => modelProvider(m) === cfg.provider) ?? null;
    }
    if (!chosen) chosen = available.find((m) => /jev/i.test(`${modelId(m)} ${m?.name ?? ""}`)) ?? null;
    if (!chosen) chosen = available.find((m) => modelProvider(m).toLowerCase().includes("command")) ?? null;
    if (!chosen) chosen = available[0] ?? null;
    if (!chosen) {
      const direct = directFallback();
      if (direct) return direct;
      return {
        model: null,
        status: {
          enabled: true,
          active: false,
          reason: "no available classifier (decision) models — configure Jev provider credentials",
          available: [],
          threshold: cfg.threshold,
          fallback: cfg.fallback,
        },
      };
    }
    return {
      model: chosen,
      status: {
        enabled: true,
        active: true,
        provider: modelProvider(chosen),
        model: modelId(chosen),
        available: available.map(label),
        threshold: cfg.threshold,
        fallback: cfg.fallback,
        context_messages: cfg.contextMessages,
      },
    };
  } catch (err) {
    return {
      model: null,
      status: {
        enabled: true,
        active: false,
        reason: `classifier discovery failed: ${String((err as Error)?.message ?? err)}`,
        threshold: cfg.threshold,
        fallback: cfg.fallback,
      },
    };
  }
}

export function buildNoiseState(
  store: Store,
  row: StoredMessage,
  botUsername: string | null,
  contextMessages: number,
): Record<string, unknown> {
  const recent: any[] = [];
  if (contextMessages > 0) {
    const incoming = store.recentIncoming(row.chat_id, contextMessages + 2);
    const outgoing = store.recentOutbox(row.chat_id, contextMessages);
    for (const item of incoming) {
      if (item.seq === row.seq) continue;
      recent.push({
        direction: "in",
        at: item.received_at,
        from: item.from_username ? `@${item.from_username}` : item.from_first_name || "someone",
        from_is_bot: item.from_is_bot,
        from_is_owner: item.is_owner,
        addressed_to_this_bot: item.addressed_to_me,
        text: preview(item.text, 300),
      });
    }
    for (const item of outgoing) {
      recent.push({
        direction: "out",
        at: item.created_at,
        from: botUsername ? `@${botUsername}` : "this agent",
        from_is_bot: true,
        from_is_owner: false,
        addressed_to_this_bot: false,
        text: preview(item.text, 300),
      });
    }
    recent.sort((a, b) => a.at - b.at);
  }
  const privateChat = row.chat_type === "private" || (!row.chat_type && /^\d+$/.test(row.chat_id));
  return {
    self: {
      bot_username: botUsername ? `@${botUsername}` : null,
      note: "direction='out' messages are replies sent by this Telegram bot (this agent). direction='in' are incoming messages. addressed_to_this_bot=true means an explicit @mention/command/reply/DM.",
    },
    chat: {
      id: row.chat_id,
      kind: privateChat ? "dm" : row.chat_type === "channel" ? "channel" : "group",
      type: row.chat_type || (privateChat ? "private" : "group"),
      title: row.chat_title || null,
      username: row.chat_username || null,
    },
    current: {
      seq: row.seq,
      message_id: row.message_id,
      from: {
        username: row.from_username || null,
        first_name: row.from_first_name || null,
        is_bot: row.from_is_bot,
        is_owner: row.is_owner,
      },
      addressed_to_this_bot: row.addressed_to_me,
      text: preview(row.text, 1500),
      attachments: row.files.map((f) => ({ kind: f.kind, name: f.name, size: f.size })),
      reply_to: row.reply_to
        ? {
            message_id: row.reply_to.message_id,
            from_username: row.reply_to.from_username ?? null,
            from_first_name: row.reply_to.from_first_name ?? null,
            text: preview(row.reply_to.text ?? "", 500),
            attachments: (row.reply_to.files ?? []).map((f) => ({ kind: f.kind, name: f.name })),
          }
        : null,
    },
    recent_history: contextMessages > 0 ? recent.slice(-contextMessages) : [],
  };
}

