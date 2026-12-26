import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { IncomingFile, IncomingMessage } from "./parser.js";
import { SCHEMA_SQL, MIGRATION_COLUMNS } from "./store-schema.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function pidAlive(pid: number): boolean {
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

export class StoreBase {
  readonly dbPath: string;
  protected readonly db: DatabaseSync;

  constructor(stateDir: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.dbPath = path.join(stateDir, "state.sqlite");
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(SCHEMA_SQL);
    this.migrateColumns();
  }

  private migrateColumns(): void {
    const existing = new Set(
      (this.db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>).map((c) => c.name),
    );
    for (const [name, definition] of MIGRATION_COLUMNS) {
      if (!existing.has(name)) this.db.exec(`ALTER TABLE messages ADD COLUMN ${name} ${definition}`);
    }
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

  protected rowToMessage(row: any): StoredMessage {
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
