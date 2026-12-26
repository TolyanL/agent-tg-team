import { StoreBase, pidAlive, type StoredMessage } from "./store-base.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export class StoreSocial extends StoreBase {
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
    this.db.prepare("DELETE FROM session_subscriptions WHERE session_id = ?").run(sessionId);
  }

  subscribeSession(sessionId: string, chatKey: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO session_subscriptions (session_id, chat_key, created_at) VALUES (?, ?, ?)")
      .run(sessionId, String(chatKey), Date.now());
  }

  unsubscribeSession(sessionId: string, chatKey?: string): void {
    if (chatKey === undefined) {
      this.db.prepare("DELETE FROM session_subscriptions WHERE session_id = ?").run(sessionId);
    } else {
      this.db
        .prepare("DELETE FROM session_subscriptions WHERE session_id = ? AND chat_key = ?")
        .run(sessionId, String(chatKey));
    }
  }

  listSessionSubscriptions(sessionId: string): string[] {
    const rows = this.db
      .prepare("SELECT chat_key FROM session_subscriptions WHERE session_id = ? ORDER BY chat_key")
      .all(sessionId) as Array<{ chat_key: string }>;
    return rows.map((row) => row.chat_key);
  }

  isSessionSubscribed(sessionId: string, chatId: string): boolean {
    const row = this.db
      .prepare(
        "SELECT 1 AS ok FROM session_subscriptions WHERE session_id = ? AND chat_key IN ('*', ?) LIMIT 1",
      )
      .get(sessionId, String(chatId)) as { ok: number } | undefined;
    return Boolean(row);
  }

  listSubscribedSessionsForChat(chatId: string): string[] {
    const rows = this.db
      .prepare(
        "SELECT DISTINCT session_id FROM session_subscriptions WHERE chat_key IN ('*', ?)",
      )
      .all(String(chatId)) as Array<{ session_id: string }>;
    return rows.map((row) => row.session_id);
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
}
