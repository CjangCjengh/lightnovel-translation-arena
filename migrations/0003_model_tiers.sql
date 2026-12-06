-- Add model_tier ('flagship' | 'local' | 'community' | 'tw') and in_default_pool (1 | 0)
ALTER TABLE participants ADD COLUMN model_tier TEXT NOT NULL DEFAULT 'flagship';
ALTER TABLE participants ADD COLUMN in_default_pool INTEGER NOT NULL DEFAULT 1;

UPDATE participants SET model_tier = 'tw', in_default_pool = 1 WHERE kind = 'tw_translator';
UPDATE participants SET model_tier = 'community' WHERE kind = 'model' AND source = 'community';
UPDATE participants SET model_tier = 'flagship', in_default_pool = 1 WHERE kind = 'model' AND source = 'official' AND id != 'model:sakura-14b-qwen3-v2.0beta1';
