ALTER TABLE deployment_runs ADD COLUMN IF NOT EXISTS completion_context JSONB;
