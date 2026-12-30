/** Timestamps are epoch milliseconds. Columns ending in _json hold JSON text. */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS chat_sessions (
  user_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  collection  TEXT NOT NULL,
  chat_name   TEXT,
  language    TEXT NOT NULL DEFAULT 'hi',
  grade       TEXT NOT NULL DEFAULT '12',
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  PRIMARY KEY (user_id, session_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS chat_sessions_recent ON chat_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS chat_messages (
  id                  INTEGER PRIMARY KEY,
  user_id             TEXT NOT NULL,
  session_id          TEXT NOT NULL,
  role                TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content             TEXT NOT NULL,
  timestamp           INTEGER NOT NULL,
  sources_json        TEXT,
  translated_content  TEXT,
  translated_language TEXT,
  FOREIGN KEY (user_id, session_id)
    REFERENCES chat_sessions (user_id, session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS chat_messages_session ON chat_messages (user_id, session_id, id);

CREATE TABLE IF NOT EXISTS documents (
  file_id     TEXT PRIMARY KEY,
  file_name   TEXT NOT NULL,
  mime_type   TEXT NOT NULL DEFAULT 'application/pdf',
  user_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  language    TEXT,
  created_at  INTEGER NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS documents_session ON documents (user_id, session_id);

CREATE TABLE IF NOT EXISTS document_pages (
  id          INTEGER PRIMARY KEY,
  file_id     TEXT NOT NULL REFERENCES documents (file_id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  content     TEXT NOT NULL,
  UNIQUE (file_id, page_number)
);

CREATE TABLE IF NOT EXISTS stitch_sessions (
  user_id           TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  session_name      TEXT,
  topic             TEXT NOT NULL DEFAULT '',
  grade             TEXT NOT NULL DEFAULT '',
  subject           TEXT NOT NULL DEFAULT '',
  custom_grade      TEXT,
  custom_subject    TEXT,
  english_content   TEXT NOT NULL DEFAULT '',
  thinking_text     TEXT,
  translations_json TEXT NOT NULL DEFAULT '{}',
  markdown_enabled  INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (user_id, session_id)
);
CREATE INDEX IF NOT EXISTS stitch_sessions_recent ON stitch_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS board_sessions (
  user_id           TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  session_name      TEXT,
  drawing_json      TEXT NOT NULL DEFAULT '[]',
  cards_json        TEXT NOT NULL DEFAULT '[]',
  sticky_notes_json TEXT NOT NULL DEFAULT '[]',
  view_x            REAL NOT NULL DEFAULT 0,
  view_y            REAL NOT NULL DEFAULT 0,
  zoom              REAL NOT NULL DEFAULT 1,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (user_id, session_id)
);
CREATE INDEX IF NOT EXISTS board_sessions_recent ON board_sessions (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS plans (
  id                INTEGER PRIMARY KEY,
  user_id           TEXT NOT NULL,
  session_id        TEXT NOT NULL,
  generated_plan    TEXT NOT NULL,
  translations_json TEXT NOT NULL DEFAULT '{}',
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS plans_session ON plans (user_id, session_id, id DESC);

CREATE TABLE IF NOT EXISTS lmr_history (
  id                TEXT PRIMARY KEY,
  file_id           TEXT NOT NULL UNIQUE,
  file_name         TEXT NOT NULL,
  user_id           TEXT,
  session_id        TEXT,
  language          TEXT NOT NULL DEFAULT 'english',
  tone              TEXT NOT NULL DEFAULT 'professional',
  summary_json      TEXT,
  questions_json    TEXT,
  quiz_json         TEXT,
  recall_notes_json TEXT,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS lmr_history_user ON lmr_history (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS lmr_history_session ON lmr_history (session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS document_trees (
  user_id     TEXT NOT NULL,
  session_id  TEXT NOT NULL,
  document_id TEXT NOT NULL,
  tree_json   TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (user_id, session_id, document_id)
);

-- Vectors sit in their own table so a search never reads the chunk text.
CREATE TABLE IF NOT EXISTS chunks (
  id            INTEGER PRIMARY KEY,
  chunk_id      TEXT NOT NULL UNIQUE,
  collection    TEXT NOT NULL,
  file_id       TEXT NOT NULL,
  file_name     TEXT NOT NULL,
  page          INTEGER,
  content       TEXT NOT NULL,
  metadata_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS chunks_file ON chunks (collection, file_id);

CREATE TABLE IF NOT EXISTS chunk_vectors (
  id         INTEGER PRIMARY KEY REFERENCES chunks (id) ON DELETE CASCADE,
  collection TEXT NOT NULL,
  file_id    TEXT NOT NULL,
  embedding  BLOB NOT NULL
);
CREATE INDEX IF NOT EXISTS chunk_vectors_file ON chunk_vectors (collection, file_id);
`;
