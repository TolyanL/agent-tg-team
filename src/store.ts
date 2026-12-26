import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IncomingFile, IncomingMessage } from "./parser.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === "EPERM";
  }
}

export interface StoredMessage extends IncomingMessage {
  seq: number;
  received_at: number;
}

export class Store {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.dbPath = path.join(stateDir, "state.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL DEFAULT '',
        chat_title TEXT NOT NULL DEFAULT '',
        chat_username TEXT NOT NULL DEFAULT '',
        message_id INTEGER NOT NULL,
        from_id INTEGER NOT NULL,
        from_username TEXT NOT NULL DEFAULT '',
        from_first_name TEXT NOT NULL DEFAULT '',
        from_is_bot INTEGER NOT NULL DEFAULT 0,
        is_owner INTEGER NOT NULL DEFAULT 0,
        addressed INTEGER NOT NULL DEFAULT 0,
        date INTEGER NOT NULL,
        text TEXT NOT NULL,
        files TEXT NOT NULL,
        reply_to TEXT,
        received_at INTEGER NOT NULL,
        UNIQUE(chat_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS polls (
        poll_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL DEFAULT '',
        message_id INTEGER NOT NULL DEFAULT 0,
        question TEXT NOT NULL DEFAULT '',
        type TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        state TEXT,
        answers TEXT NOT NULL DEFAULT '[]'
      );
      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        pid INTEGER NOT NULL,
        cwd TEXT NOT NULL,
        project TEXT NOT NULL,
        label TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        busy INTEGER NOT NULL DEFAULT 0,
        last_active_at INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        started_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS session_engaged (
        session_id TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        last_engaged_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, chat_key)
      );
      CREATE TABLE IF NOT EXISTS router_lease (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner_session_id TEXT NOT NULL,
        pid INTEGER NOT NULL,
        heartbeat_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS notifications (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        message_seq INTEGER NOT NULL,
        chat_id TEXT NOT NULL,
        target_session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        confidence REAL,
        reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(message_seq, target_session_id)
      );
      CREATE TABLE IF NOT EXISTS outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        text TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(chat_id, message_id)
      );
      CREATE TABLE IF NOT EXISTS lease (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        owner TEXT NOT NULL,
        pid INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    this.migrateColumns();
  }

  private migrateColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    const columns: Array<[string, string]> = [
      ["chat_type", "TEXT NOT NULL DEFAULT ''"],
      ["chat_title", "TEXT NOT NULL DEFAULT ''"],
      ["chat_username", "TEXT NOT NULL DEFAULT ''"],
      ["from_first_name", "TEXT NOT NULL DEFAULT ''"],
      ["from_is_bot", "INTEGER NOT NULL DEFAULT 0"],
      ["is_owner", "INTEGER NOT NULL DEFAULT 0"],
      ["addressed", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [name, definition] of columns) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`);
    }
  }

  recordOutgoing(opts: { chatId: string; messageId: number; text: string }): void {
    if (!opts.text?.trim() || !opts.messageId) return;
    this.db
      .prepare("INSERT OR IGNORE INTO outbox (chat_id, message_id, text, created_at) VALUES (?, ?, ?, ?)")
      .run(opts.chatId, opts.messageId, opts.text.trim(), Date.now());
  }

  recentOutbox(chatId: string, limit = 10): Array<{ message_id: number; text: string; created_at: number }> {
    const rows = this.db
      .prepare("SELECT message_id, text, created_at FROM outbox WHERE chat_id = ? ORDER BY seq DESC LIMIT ?")
      .all(chatId, limit) as any[];
    return rows.reverse().map((row) => ({
      message_id: Number(row.message_id),
      text: row.text,
      created_at: Number(row.created_at),
    }));
  }

  touchEngaged(sessionId: string, chatId: string): void {
    if (!sessionId) return;
    this.db
      .prepare(
        `INSERT INTO session_engaged (session_id, chat_key, last_engaged_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id, chat_key) DO UPDATE SET last_engaged_at = excluded.last_engaged_at`,
      )
      .run(sessionId, String(chatId), Date.now());
  }

  isEngaged(sessionId: string, chatId: string, ttlMs: number): boolean {
    if (!sessionId) return false;
    const row = this.db
      .prepare("SELECT last_engaged_at FROM session_engaged WHERE session_id = ? AND chat_key = ?")
      .get(sessionId, String(chatId)) as { last_engaged_at: number } | undefined;
    return Boolean(row) && Date.now() - Number(row!.last_engaged_at) <= ttlMs;
  }

  private notificationRowToEntry(row: any): {
    notification_seq: number;
    message_seq: number;
    kind: string;
    status: string;
    confidence: number | null;
    reason: string | null;
    message: StoredMessage;
  } {
    return {
      notification_seq: Number(row.nseq),
      message_seq: Number(row.message_seq),
      kind: row.kind,
      status: row.status,
      confidence: row.confidence === null || row.confidence === undefined ? null : Number(row.confidence),
      reason: row.reason ?? null,
      message: this.rowToMessage(row),
    };
  }

  listSessionNotifications(
    sessionId: string,
    statuses: string[],
    limit = 20,
  ): Array<{
    notification_seq: number;
    message_seq: number;
    kind: string;
    status: string;
    confidence: number | null;
    reason: string | null;
    message: StoredMessage;
  }> {
    if (!sessionId || statuses.length === 0) return [];
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT n.seq AS nseq, n.message_seq, n.kind, n.status, n.confidence, n.reason, m.*
         FROM notifications n JOIN messages m ON m.seq = n.message_seq
         WHERE n.target_session_id = ? AND n.status IN (${placeholders})
         ORDER BY n.seq ASC LIMIT ?`,
      )
      .all(sessionId, ...statuses, limit) as any[];
    return rows.map((row) => this.notificationRowToEntry(row));
  }

  findSessionNotification(sessionId: string, messageSeq: number): {
    notification_seq: number;
    message_seq: number;
    kind: string;
    status: string;
    confidence: number | null;
    reason: string | null;
    message: StoredMessage;
  } | null {
    const row = this.db
      .prepare(
        `SELECT n.seq AS nseq, n.message_seq, n.kind, n.status, n.confidence, n.reason, m.*
         FROM notifications n JOIN messages m ON m.seq = n.message_seq
         WHERE n.target_session_id = ? AND n.message_seq = ? LIMIT 1`,
      )
      .get(sessionId, messageSeq) as any;
    return row ? this.notificationRowToEntry(row) : null;
  }

  updateNotificationStatus(sessionId: string, messageSeq: number, nextStatus: string, allowed: string[]): boolean {
    if (allowed.length === 0) return false;
    const placeholders = allowed.map(() => "?").join(", ");
    const result = this.db
      .prepare(
        `UPDATE notifications SET status = ?, updated_at = ?
         WHERE target_session_id = ? AND message_seq = ? AND status IN (${placeholders})`,
      )
      .run(nextStatus, Date.now(), sessionId, messageSeq, ...allowed);
    return Number(result.changes) > 0;
  }

  listSessionDelivered(sessionId: string, limit: number): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.* FROM notifications n JOIN messages m ON m.seq = n.message_seq
         WHERE n.target_session_id = ? AND n.status = 'delivered'
         ORDER BY m.seq ASC LIMIT ?`,
      )
      .all(sessionId, limit) as any[];
    return rows.map((row) => this.rowToMessage(row));
  }

  sessionUnreadCount(sessionId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM notifications WHERE target_session_id = ? AND status = 'delivered'")
      .get(sessionId) as { n: number };
    return Number(row.n);
  }

  async waitForSessionDelivered(
    sessionId: string,
    waitSeconds: number,
    limit: number,
  ): Promise<{ messages: StoredMessage[]; timed_out: boolean }> {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const messages = this.listSessionDelivered(sessionId, limit);
      if (messages.length > 0) return { messages, timed_out: false };
      if (Date.now() >= deadline) return { messages: [], timed_out: true };
      await sleep(200);
    }
  }

  isMessageReadableForSession(sessionId: string, messageSeq: number): boolean {
    const baseline = Number(this.getState("routing_baseline_seq") ?? 0);
    if (Number(messageSeq) <= baseline) return true;
    const row = this.db
      .prepare(
        "SELECT 1 AS ok FROM notifications WHERE target_session_id = ? AND message_seq = ? AND status IN ('delivered','read') LIMIT 1",
      )
      .get(sessionId, messageSeq) as { ok: number } | undefined;
    return Boolean(row);
  }

  historyForSession(opts: {
    sessionId: string;
    peer?: string;
    chatId?: string;
    limit: number;
    beforeSeq?: number;
    afterSeq?: number;
  }): StoredMessage[] {
    const baseline = Number(this.getState("routing_baseline_seq") ?? 0);
    const clauses: string[] = ["(m.seq <= ? OR n.status IN ('delivered','read'))"];
    const params: Array<string | number> = [opts.sessionId, baseline];
    if (opts.peer) {
      clauses.push("m.from_username = ?");
      params.push(opts.peer.replace(/^@/, "").toLowerCase());
    }
    if (opts.chatId !== undefined) {
      clauses.push("m.chat_id = ?");
      params.push(opts.chatId);
    }
    if (opts.afterSeq !== undefined) {
      clauses.push("m.seq > ?");
      params.push(opts.afterSeq);
    }
    if (opts.beforeSeq !== undefined) {
      clauses.push("m.seq < ?");
      params.push(opts.beforeSeq);
    }
    const where = clauses.join(" AND ");
    const select = `SELECT m.* FROM messages m LEFT JOIN notifications n ON n.message_seq = m.seq AND n.target_session_id = ? WHERE ${where}`;
    if (opts.afterSeq !== undefined) {
      const rows = this.db.prepare(`${select} ORDER BY m.seq ASC LIMIT ?`).all(...params, opts.limit) as any[];
      return rows.map((row) => this.rowToMessage(row));
    }
    const rows = this.db.prepare(`${select} ORDER BY m.seq DESC LIMIT ?`).all(...params, opts.limit) as any[];
    return rows.reverse().map((row) => this.rowToMessage(row));
  }

  maxMessageSeq(): number {
    const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS m FROM messages").get() as { m: number };
    return Number(row.m);
  }

  messagesAfter(seq: number, limit = 20): StoredMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(seq, limit) as any[];
    return rows.map((row) => this.rowToMessage(row));
  }

  recentIncoming(chatId: string, limit = 12): StoredMessage[] {
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE chat_id = ? ORDER BY seq DESC LIMIT ?")
      .all(String(chatId), limit) as any[];
    return rows.map((row) => this.rowToMessage(row));
  }

  upsertSession(info: {
    sessionId: string;
    pid: number;
    cwd: string;
    project: string;
    label: string;
    description: string;
    busy?: boolean;
    lastActiveAt?: number;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sessions (session_id, pid, cwd, project, label, description, busy, last_active_at, heartbeat_at, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           pid = excluded.pid, cwd = excluded.cwd, project = excluded.project, label = excluded.label,
           description = excluded.description, busy = excluded.busy, last_active_at = excluded.last_active_at,
           heartbeat_at = excluded.heartbeat_at`,
      )
      .run(
        info.sessionId,
        info.pid,
        info.cwd,
        info.project,
        info.label,
        info.description,
        info.busy ? 1 : 0,
        info.lastActiveAt ?? now,
        now,
        now,
      );
  }

  updateSession(sessionId: string, patch: { busy?: boolean; lastActiveAt?: number }): void {
    const now = Date.now();
    if (patch.busy !== undefined) {
      this.db
        .prepare(`UPDATE sessions SET busy = ?, last_active_at = ?, heartbeat_at = ? WHERE session_id = ?`)
        .run(patch.busy ? 1 : 0, patch.lastActiveAt ?? now, now, sessionId);
    } else if (patch.lastActiveAt !== undefined) {
      this.db
        .prepare("UPDATE sessions SET last_active_at = ?, heartbeat_at = ? WHERE session_id = ?")
        .run(patch.lastActiveAt, now, sessionId);
    } else {
      this.db.prepare("UPDATE sessions SET heartbeat_at = ? WHERE session_id = ?").run(now, sessionId);
    }
  }

  deleteSession(sessionId: string): void {
    this.db.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
    this.db.prepare("DELETE FROM session_engaged WHERE session_id = ?").run(sessionId);
  }

  listLiveSessions(ttlMs: number, max = 20): Array<{
    session_id: string;
    pid: number;
    cwd: string;
    project: string;
    label: string;
    description: string;
    busy: boolean;
    last_active_at: number;
    heartbeat_at: number;
  }> {
    const cutoff = Date.now() - ttlMs;
    const rows = this.db
      .prepare("SELECT * FROM sessions WHERE heartbeat_at >= ? ORDER BY last_active_at DESC, started_at DESC LIMIT ?")
      .all(cutoff, max) as any[];
    return rows.map((row) => ({
      session_id: row.session_id,
      pid: Number(row.pid),
      cwd: row.cwd,
      project: row.project,
      label: row.label,
      description: row.description,
      busy: Boolean(row.busy),
      last_active_at: Number(row.last_active_at),
      heartbeat_at: Number(row.heartbeat_at),
    }));
  }

  acquireRouterLease(ownerSessionId: string, pid: number, ttlMs: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT owner_session_id, pid, heartbeat_at FROM router_lease WHERE id = 1")
        .get() as { owner_session_id: string; pid: number; heartbeat_at: number } | undefined;
      const now = Date.now();
      const ownerAlive = row ? pidAlive(Number(row.pid)) : false;
      const free =
        !row ||
        row.owner_session_id === ownerSessionId ||
        now - Number(row.heartbeat_at) > ttlMs ||
        !ownerAlive;
      if (free) {
        this.db
          .prepare(
            `INSERT INTO router_lease (id, owner_session_id, pid, heartbeat_at) VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET owner_session_id = excluded.owner_session_id, pid = excluded.pid, heartbeat_at = excluded.heartbeat_at`,
          )
          .run(ownerSessionId, pid, now);
      }
      this.db.exec("COMMIT");
      return free;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  releaseRouterLease(ownerSessionId: string): void {
    this.db.prepare("DELETE FROM router_lease WHERE id = 1 AND owner_session_id = ?").run(ownerSessionId);
  }

  routerLeaseOwner(): string | null {
    const row = this.db.prepare("SELECT owner_session_id FROM router_lease WHERE id = 1").get() as
      | { owner_session_id: string }
      | undefined;
    return row?.owner_session_id ?? null;
  }

  insertNotification(opts: {
    messageSeq: number;
    chatId: string;
    targetSessionId: string;
    kind: string;
    confidence?: number | null;
    reason?: string | null;
  }): boolean {
    const now = Date.now();
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO notifications
          (message_seq, chat_id, target_session_id, kind, status, confidence, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
      )
      .run(
        opts.messageSeq,
        opts.chatId,
        opts.targetSessionId,
        opts.kind,
        opts.confidence ?? null,
        opts.reason ?? null,
        now,
        now,
      );
    return Number(result.changes) > 0;
  }

  getState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM state WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setState(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  deleteState(key: string): void {
    this.db.prepare("DELETE FROM state WHERE key = ?").run(key);
  }

  getCursor(): number {
    return Number(this.getState("cursor") ?? 0);
  }

  setCursor(seq: number): void {
    this.setState("cursor", String(seq));
  }

  insertMessage(msg: IncomingMessage): number | null {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO messages
          (chat_id, chat_type, chat_title, chat_username, message_id, from_id, from_username, from_first_name,
           from_is_bot, is_owner, addressed, date, text, files, reply_to, received_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.chat_id,
        msg.chat_type ?? "",
        msg.chat_title ?? "",
        msg.chat_username ?? "",
        msg.message_id,
        msg.from_id,
        msg.from_username,
        msg.from_first_name,
        msg.from_is_bot ? 1 : 0,
        msg.is_owner ? 1 : 0,
        msg.addressed_to_me ? 1 : 0,
        msg.date,
        msg.text,
        JSON.stringify(msg.files),
        msg.reply_to ? JSON.stringify(msg.reply_to) : null,
        Date.now(),
      );
    if (result.changes === 0) return null;
    return Number(result.lastInsertRowid);
  }

  private rowToMessage(row: any): StoredMessage {
    return {
      seq: Number(row.seq),
      chat_id: row.chat_id,
      chat_type: row.chat_type ?? "",
      chat_title: row.chat_title ?? "",
      chat_username: row.chat_username ?? "",
      message_id: Number(row.message_id),
      from_id: Number(row.from_id),
      from_username: row.from_username ?? "",
      from_first_name: row.from_first_name ?? "",
      from_is_bot: Boolean(row.from_is_bot),
      is_owner: Boolean(row.is_owner),
      addressed_to_me: Boolean(row.addressed),
      date: Number(row.date),
      text: row.text,
      files: JSON.parse(row.files) as IncomingFile[],
      reply_to: row.reply_to ? JSON.parse(row.reply_to) : null,
      received_at: Number(row.received_at),
    };
  }

  listUnread(limit: number): StoredMessage[] {
    const cursor = this.getCursor();
    const rows = this.db
      .prepare("SELECT * FROM messages WHERE seq > ? ORDER BY seq ASC LIMIT ?")
      .all(cursor, limit) as any[];
    return rows.map((row) => this.rowToMessage(row));
  }

  unreadCount(): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE seq > ?")
      .get(this.getCursor()) as { n: number };
    return Number(row.n);
  }

  async waitForUnread(waitSeconds: number, limit: number): Promise<{ messages: StoredMessage[]; timed_out: boolean }> {
    const deadline = Date.now() + waitSeconds * 1000;
    for (;;) {
      const messages = this.listUnread(limit);
      if (messages.length > 0) return { messages, timed_out: false };
      if (Date.now() >= deadline) return { messages: [], timed_out: true };
      await sleep(200);
    }
  }

  private ensurePollRow(pollId: string, question = "", type = ""): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO polls (poll_id, chat_id, message_id, question, type, created_at, state, answers)
         VALUES (?, '', 0, ?, ?, ?, NULL, '[]')`,
      )
      .run(pollId, question, type, Date.now());
  }

  rememberPoll(opts: { pollId: string; chatId: string; messageId: number; question: string; type?: string }): void {
    this.db
      .prepare(
        `INSERT INTO polls (poll_id, chat_id, message_id, question, type, created_at, state, answers)
         VALUES (?, ?, ?, ?, ?, ?, NULL, '[]')
         ON CONFLICT(poll_id) DO UPDATE SET
           chat_id = excluded.chat_id,
           message_id = excluded.message_id,
           question = excluded.question,
           type = excluded.type`,
      )
      .run(opts.pollId, opts.chatId, opts.messageId, opts.question, opts.type ?? "", Date.now());
  }

  recordPollState(poll: Record<string, any>): void {
    const pollId = String(poll?.id ?? "");
    if (!pollId) return;
    this.ensurePollRow(pollId, String(poll.question ?? ""), String(poll.type ?? ""));
    this.db
      .prepare("UPDATE polls SET state = ?, question = COALESCE(NULLIF(question, ''), ?), type = COALESCE(NULLIF(type, ''), ?) WHERE poll_id = ?")
      .run(JSON.stringify(poll), String(poll.question ?? ""), String(poll.type ?? ""), pollId);
  }

  recordPollAnswer(answer: Record<string, any>): void {
    const pollId = String(answer?.poll_id ?? "");
    if (!pollId) return;
    this.ensurePollRow(pollId);
    const row = this.db.prepare("SELECT answers FROM polls WHERE poll_id = ?").get(pollId) as { answers: string } | undefined;
    let answers: any[] = [];
    try {
      answers = JSON.parse(row?.answers ?? "[]");
    } catch {
      answers = [];
    }
    const user = answer.user ?? {};
    const voterChat = answer.voter_chat ?? {};
    const entry = {
      user_id: user.id,
      username: user.username,
      first_name: user.first_name,
      voter_chat_id: voterChat.id,
      voter_chat_title: voterChat.title,
      voter_chat_username: voterChat.username,
      option_ids: Array.isArray(answer.option_ids) ? answer.option_ids.map(Number) : [],
      at: Date.now(),
    };
    const key = (a: any) =>
      a.user_id !== undefined
        ? `u:${a.user_id}`
        : a.voter_chat_id !== undefined
          ? `c:${a.voter_chat_id}`
          : `x:${a.at}`;
    const entryKey = key(entry);
    answers = answers.filter((a) => key(a) !== entryKey);
    answers.push(entry);
    this.db.prepare("UPDATE polls SET answers = ? WHERE poll_id = ?").run(JSON.stringify(answers), pollId);
  }

  findPoll(opts: { pollId?: string; chatId?: string; messageId?: number }): {
    poll_id: string;
    chat_id: string;
    message_id: number;
    question: string;
    type: string;
    created_at: number;
    state: Record<string, any> | null;
    answers: any[];
  } | null {
    let row: any;
    if (opts.pollId) {
      row = this.db.prepare("SELECT * FROM polls WHERE poll_id = ?").get(opts.pollId);
    } else if (opts.messageId !== undefined && opts.chatId !== undefined) {
      row = this.db.prepare("SELECT * FROM polls WHERE chat_id = ? AND message_id = ? ORDER BY created_at DESC LIMIT 1").get(opts.chatId, opts.messageId);
    } else if (opts.messageId !== undefined) {
      row = this.db.prepare("SELECT * FROM polls WHERE message_id = ? ORDER BY created_at DESC LIMIT 1").get(opts.messageId);
    }
    if (!row) return null;
    let state: Record<string, any> | null = null;
    let answers: any[] = [];
    try {
      state = row.state ? JSON.parse(row.state) : null;
    } catch {
      state = null;
    }
    try {
      answers = row.answers ? JSON.parse(row.answers) : [];
    } catch {
      answers = [];
    }
    return {
      poll_id: row.poll_id,
      chat_id: row.chat_id,
      message_id: Number(row.message_id),
      question: row.question,
      type: row.type,
      created_at: Number(row.created_at),
      state,
      answers,
    };
  }

  history(opts: {
    peer?: string;
    chatId?: string;
    limit: number;
    beforeSeq?: number;
    afterSeq?: number;
  }): StoredMessage[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (opts.peer) {
      clauses.push("from_username = ?");
      params.push(opts.peer.replace(/^@/, "").toLowerCase());
    }
    if (opts.chatId !== undefined) {
      clauses.push("chat_id = ?");
      params.push(opts.chatId);
    }
    if (opts.afterSeq !== undefined) {
      clauses.push("seq > ?");
      params.push(opts.afterSeq);
    }
    if (opts.beforeSeq !== undefined) {
      clauses.push("seq < ?");
      params.push(opts.beforeSeq);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    if (opts.afterSeq !== undefined) {
      const rows = this.db
        .prepare(`SELECT * FROM messages ${where} ORDER BY seq ASC LIMIT ?`)
        .all(...params, opts.limit) as any[];
      return rows.map((row) => this.rowToMessage(row));
    }
    const rows = this.db
      .prepare(`SELECT * FROM messages ${where} ORDER BY seq DESC LIMIT ?`)
      .all(...params, opts.limit) as any[];
    return rows.reverse().map((row) => this.rowToMessage(row));
  }

  findBySeq(seq: number): StoredMessage | null {
    const row = this.db.prepare("SELECT * FROM messages WHERE seq = ?").get(seq) as any;
    return row ? this.rowToMessage(row) : null;
  }

  latestFromSender(sender: { id?: number; username?: string }): StoredMessage | null {
    let row: any;
    if (sender.id !== undefined) {
      row = this.db
        .prepare("SELECT * FROM messages WHERE from_id = ? ORDER BY seq DESC LIMIT 1")
        .get(sender.id);
    } else {
      const username = (sender.username ?? "").replace(/^@/, "").toLowerCase();
      row = this.db
        .prepare("SELECT * FROM messages WHERE from_username = ? AND from_username != '' ORDER BY seq DESC LIMIT 1")
        .get(username);
    }
    return row ? this.rowToMessage(row) : null;
  }

  tryAcquireLease(owner: string, pid: number, ttlMs: number): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db.prepare("SELECT owner, pid, updated_at FROM lease WHERE id = 1").get() as
        | { owner: string; pid: number; updated_at: number }
        | undefined;
      const now = Date.now();
      const free = !row || row.owner === owner || now - Number(row.updated_at) > ttlMs || !pidAlive(Number(row.pid));
      if (free) {
        this.db
          .prepare(
            `INSERT INTO lease (id, owner, pid, updated_at) VALUES (1, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET owner = excluded.owner, pid = excluded.pid, updated_at = excluded.updated_at`,
          )
          .run(owner, pid, now);
      }
      this.db.exec("COMMIT");
      return free;
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  heartbeatLease(owner: string): void {
    this.db.prepare("UPDATE lease SET updated_at = ? WHERE id = 1 AND owner = ?").run(Date.now(), owner);
  }

  releaseLease(owner: string): void {
    this.db.prepare("DELETE FROM lease WHERE id = 1 AND owner = ?").run(owner);
  }

  leaseOwner(): string | null {
    const row = this.db.prepare("SELECT owner FROM lease WHERE id = 1").get() as
      | { owner: string }
      | undefined;
    return row?.owner ?? null;
  }

  close(): void {
    this.db.close();
  }
}
