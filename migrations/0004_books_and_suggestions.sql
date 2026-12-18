-- Book series catalog (from parallel JP-ZH corpus) and reader book nominations
CREATE TABLE IF NOT EXISTS corpus_series (
  series_ja TEXT PRIMARY KEY,
  title_zh TEXT NOT NULL,
  search_aliases TEXT NOT NULL DEFAULT '',
  vol_count INTEGER NOT NULL DEFAULT 1,
  translators_text TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_suggestion_votes (
  id TEXT PRIMARY KEY,
  series_ja TEXT NOT NULL REFERENCES corpus_series(series_ja),
  voter_key TEXT NOT NULL,
  annotator_id TEXT,
  voter_nickname TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(series_ja, voter_key)
);

CREATE INDEX IF NOT EXISTS idx_book_votes_series ON book_suggestion_votes(series_ja);
CREATE INDEX IF NOT EXISTS idx_book_votes_voter ON book_suggestion_votes(voter_key);
CREATE INDEX IF NOT EXISTS idx_passages_series_ja ON passages(series_ja);
