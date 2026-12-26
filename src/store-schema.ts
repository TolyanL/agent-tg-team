export const SCHEMA_SQL = `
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
      CREATE TABLE IF NOT EXISTS session_subscriptions (
        session_id TEXT NOT NULL,
        chat_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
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
`;

export const MIGRATION_COLUMNS: Array<[string, string]> = [
  ["chat_type", "TEXT NOT NULL DEFAULT ''"],
  ["chat_title", "TEXT NOT NULL DEFAULT ''"],
  ["chat_username", "TEXT NOT NULL DEFAULT ''"],
  ["from_first_name", "TEXT NOT NULL DEFAULT ''"],
  ["from_is_bot", "INTEGER NOT NULL DEFAULT 0"],
  ["is_owner", "INTEGER NOT NULL DEFAULT 0"],
  ["addressed", "INTEGER NOT NULL DEFAULT 0"],
];
