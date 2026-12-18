-- Personal translator book + translation contributions (chunked pure text, private to admin)
CREATE TABLE IF NOT EXISTS book_contributions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  translator_nickname TEXT NOT NULL,
  series_ja TEXT NOT NULL,
  title_zh TEXT NOT NULL DEFAULT '',
  bookwalker_url TEXT,
  scope_note TEXT,
  ja_filename TEXT NOT NULL,
  zh_filename TEXT NOT NULL,
  ja_char_count INTEGER NOT NULL,
  zh_char_count INTEGER NOT NULL,
  ja_line_count INTEGER NOT NULL,
  zh_line_count INTEGER NOT NULL,
  preview_ja TEXT NOT NULL,
  preview_zh TEXT NOT NULL,
  text_purged INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_review',
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_contribution_chunks (
  contribution_id TEXT NOT NULL REFERENCES book_contributions(id),
  side TEXT NOT NULL CHECK (side IN ('ja', 'zh')),
  seq INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (contribution_id, side, seq)
);

CREATE INDEX IF NOT EXISTS idx_book_contrib_status ON book_contributions(status, created_at);
