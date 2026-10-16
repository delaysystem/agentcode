-- Web worker compiled-bundle cache: same content-keyed design as
-- gateway_bundles, plus the effective policy (web drafts console policies
-- per action mode at describe time).
CREATE TABLE IF NOT EXISTS web_bundles (
  cache_key TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  bundle_hash TEXT NOT NULL,
  bundle TEXT NOT NULL,
  description TEXT NOT NULL,
  policy TEXT NOT NULL,
  updated INTEGER NOT NULL
);
