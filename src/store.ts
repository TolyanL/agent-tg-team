import { StoreSocial } from "./store-social.js";

export type { StoredMessage } from "./store-base.js";

export class Store extends StoreSocial {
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
}
