-- Support reader nominations for books outside the existing parallel corpus catalog
ALTER TABLE corpus_series ADD COLUMN source TEXT NOT NULL DEFAULT 'corpus';
ALTER TABLE corpus_series ADD COLUMN bookwalker_url TEXT;

CREATE INDEX IF NOT EXISTS idx_corpus_series_source ON corpus_series(source);
