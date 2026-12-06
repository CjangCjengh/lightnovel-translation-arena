-- D1 Schema for Light Novel Translation Blind AB Arena

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model', 'tw_translator')),
  model_name TEXT,
  reasoning_effort TEXT,
  translator_name TEXT,
  is_recommended INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'official' CHECK (source IN ('official', 'community')),
  submitter_name TEXT,
  model_tier TEXT NOT NULL DEFAULT 'flagship',
  in_default_pool INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  elo_rating REAL NOT NULL DEFAULT 1500.0,
  elo_ci_low REAL NOT NULL DEFAULT 1500.0,
  elo_ci_high REAL NOT NULL DEFAULT 1500.0,
  matches_count INTEGER NOT NULL DEFAULT 0,
  wins_count INTEGER NOT NULL DEFAULT 0,
  losses_count INTEGER NOT NULL DEFAULT 0,
  ties_count INTEGER NOT NULL DEFAULT 0,
  dynamic_weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_participants_kind_active ON participants(kind, active);

CREATE TABLE IF NOT EXISTS passages (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  series_ja TEXT NOT NULL,
  series_zh TEXT NOT NULL,
  volume_label TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  tw_participant_id TEXT NOT NULL REFERENCES participants(id),
  tw_translator_group TEXT NOT NULL CHECK (tw_translator_group IN ('recommended', 'other')),
  context_note TEXT NOT NULL,
  glossary_json TEXT NOT NULL,
  ja_paragraphs_json TEXT NOT NULL,
  char_count_ja INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passages_tw_participant ON passages(tw_participant_id);
CREATE INDEX IF NOT EXISTS idx_passages_tw_group ON passages(tw_translator_group);

CREATE TABLE IF NOT EXISTS translations (
  id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL REFERENCES passages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  zh_paragraphs_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(passage_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_translations_passage ON translations(passage_id);
CREATE INDEX IF NOT EXISTS idx_translations_participant ON translations(participant_id);

CREATE TABLE IF NOT EXISTS annotators (
  id TEXT PRIMARY KEY,
  nickname TEXT NOT NULL,
  recovery_code_hash TEXT NOT NULL UNIQUE,
  votes_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotators_nickname ON annotators(nickname);

CREATE TABLE IF NOT EXISTS match_assignments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  annotator_id TEXT NOT NULL REFERENCES annotators(id),
  passage_id TEXT NOT NULL REFERENCES passages(id),
  left_participant_id TEXT NOT NULL REFERENCES participants(id),
  right_participant_id TEXT NOT NULL REFERENCES participants(id),
  filter_mode TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned', 'voted', 'skipped')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assignments_session ON match_assignments(session_id);
CREATE INDEX IF NOT EXISTS idx_assignments_annotator ON match_assignments(annotator_id, status);

CREATE TABLE IF NOT EXISTS votes (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL UNIQUE REFERENCES match_assignments(id),
  session_id TEXT NOT NULL,
  annotator_id TEXT NOT NULL REFERENCES annotators(id),
  annotator_nickname TEXT NOT NULL,
  passage_id TEXT NOT NULL REFERENCES passages(id),
  left_participant_id TEXT NOT NULL REFERENCES participants(id),
  right_participant_id TEXT NOT NULL REFERENCES participants(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('left', 'right', 'tie')),
  reason TEXT,
  read_duration_ms INTEGER,
  filter_mode TEXT NOT NULL DEFAULT 'default',
  synced_to_hf INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_votes_session ON votes(session_id);
CREATE INDEX IF NOT EXISTS idx_votes_annotator ON votes(annotator_id);
CREATE INDEX IF NOT EXISTS idx_votes_created ON votes(created_at);
CREATE INDEX IF NOT EXISTS idx_votes_unsynced ON votes(synced_to_hf);

CREATE TABLE IF NOT EXISTS agent_submissions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  submitter_nickname TEXT NOT NULL,
  model_name TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('in_progress', 'pending_review', 'approved', 'rejected')),
  submitted_count INTEGER NOT NULL DEFAULT 0,
  valid_count INTEGER NOT NULL DEFAULT 0,
  approved_participant_id TEXT REFERENCES participants(id),
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_submissions_status ON agent_submissions(status, updated_at);

CREATE TABLE IF NOT EXISTS agent_submission_items (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES agent_submissions(id),
  passage_id TEXT NOT NULL REFERENCES passages(id),
  zh_paragraphs_json TEXT NOT NULL,
  qc_passed INTEGER NOT NULL DEFAULT 0,
  qc_report_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(submission_id, passage_id)
);

CREATE INDEX IF NOT EXISTS idx_submission_items_sub ON agent_submission_items(submission_id);

CREATE TABLE IF NOT EXISTS system_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hf_sync_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_source TEXT NOT NULL,
  votes_count INTEGER NOT NULL,
  submissions_count INTEGER NOT NULL,
  status TEXT NOT NULL,
  commit_url TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);
