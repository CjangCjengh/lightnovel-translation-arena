export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  HF_DATASET_REPO: string;
  SITE_NAME: string;
  HF_TOKEN?: string;
  ADMIN_TOKEN?: string;
}

export interface GlossaryEntry {
  ja: string;
  zh: string;
  type?: 'PER' | 'LOC' | 'ORG' | 'TERM' | string;
  note?: string;
}

export interface ParticipantRow {
  id: string;
  display_name: string;
  kind: 'model' | 'tw_translator';
  model_name: string | null;
  reasoning_effort: string | null;
  translator_name: string | null;
  is_recommended: number;
  source: 'official' | 'community';
  submitter_name: string | null;
  model_tier?: 'flagship' | 'local' | 'community' | 'tw' | 'fan';
  in_default_pool?: number;
  active: number;
  elo_rating: number;
  elo_ci_low: number;
  elo_ci_high: number;
  matches_count: number;
  wins_count: number;
  losses_count: number;
  ties_count: number;
  dynamic_weight: number;
  created_at: string;
}

export interface PassageRow {
  id: string;
  sort_order: number;
  series_ja: string;
  series_zh: string;
  volume_label: string;
  repo_path: string;
  tw_participant_id: string;
  tw_translator_group: 'recommended' | 'other';
  context_note: string;
  glossary_json: string;
  ja_paragraphs_json: string;
  char_count_ja: number;
  line_count: number;
  created_at: string;
}

export interface CorpusSeriesRow {
  series_ja: string;
  title_zh: string;
  search_aliases: string;
  vol_count: number;
  translators_text: string;
  created_at: string;
}

export interface QCReport {
  passed: boolean;
  errors: string[];
  warnings: string[];
  lineCountExpected: number;
  lineCountActual: number;
  kanaCount: number;
  tradCharCount: number;
  glossaryChecked: number;
  glossaryMatched: number;
  glossaryMissed: string[];
}
