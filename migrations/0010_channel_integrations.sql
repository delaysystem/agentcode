-- Per-channel integration policy for webhook/cron conversation sessions.
-- NULL predates the setting and resolves to the same secure default as new
-- sessions (input/output PII and toxicity protection on, Laya off).
ALTER TABLE gateway_channels ADD COLUMN integrations TEXT;
