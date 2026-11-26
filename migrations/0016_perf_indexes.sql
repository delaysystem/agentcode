-- Performance indexes for cleanup retention sweeps, rate-limit sweeps, and cron channels.
CREATE INDEX IF NOT EXISTS idx_sessions_content_expires ON sessions(content_expires);
CREATE INDEX IF NOT EXISTS idx_session_registrations_expires ON session_registrations(expires);
CREATE INDEX IF NOT EXISTS idx_trace_retention_expires ON trace_retention(expires);
CREATE INDEX IF NOT EXISTS idx_content_reads_tenant_session ON content_reads(tenant, session);
CREATE INDEX IF NOT EXISTS idx_gateway_rate_limits_window ON gateway_rate_limits(window_start);
CREATE INDEX IF NOT EXISTS idx_gateway_channels_cron ON gateway_channels(cron_enabled) WHERE cron_enabled = 1;
