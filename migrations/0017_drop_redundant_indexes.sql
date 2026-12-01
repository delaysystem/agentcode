-- Drop redundant secondary indexes covered by primary keys / composite indexes.
DROP INDEX IF EXISTS session_turns_session;
DROP INDEX IF EXISTS gateway_channels_tenant;
