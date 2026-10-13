-- Gateway registry: compiled bundles, webhook channels, conversations,
-- webhook idempotency, generic mutation idempotency and rate limiting.
-- Session content itself stays in the encrypted simulator tables.
CREATE TABLE IF NOT EXISTS gateway_bundles (
  cache_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  bundle TEXT NOT NULL,
  description TEXT NOT NULL,
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_channels (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  name TEXT NOT NULL,
  agent_script TEXT NOT NULL,
  action_mode TEXT NOT NULL,
  default_subject TEXT NOT NULL,
  callback_url TEXT,
  secret_ciphertext TEXT NOT NULL,
  cron_enabled INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL,
  UNIQUE (tenant, name)
);
CREATE INDEX IF NOT EXISTS gateway_channels_tenant ON gateway_channels(tenant);
CREATE TABLE IF NOT EXISTS gateway_conversations (
  tenant TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  subject TEXT NOT NULL,
  gateway_session_id TEXT NOT NULL,
  worker_session TEXT NOT NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (tenant, channel_id, subject)
);
CREATE TABLE IF NOT EXISTS gateway_webhook_events (
  tenant TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  status TEXT NOT NULL,
  result TEXT,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (tenant, channel_id, event_id)
);
CREATE TABLE IF NOT EXISTS gateway_idempotency (
  tenant TEXT NOT NULL,
  idem_key TEXT NOT NULL,
  endpoint TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  status INTEGER NOT NULL,
  response TEXT NOT NULL,
  created INTEGER NOT NULL,
  PRIMARY KEY (tenant, idem_key, endpoint)
);
CREATE TABLE IF NOT EXISTS gateway_rate_limits (
  rate_key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
