CREATE TABLE content_keys(tenant TEXT NOT NULL,subject TEXT NOT NULL,wrapped TEXT NOT NULL,PRIMARY KEY(tenant,subject));
CREATE TABLE subject_sessions(tenant TEXT NOT NULL,session TEXT NOT NULL,subject TEXT NOT NULL,PRIMARY KEY(tenant,session));
CREATE INDEX subject_sessions_subject ON subject_sessions(tenant,subject);
CREATE TABLE content_reads(id TEXT PRIMARY KEY,tenant TEXT NOT NULL,session TEXT NOT NULL,operation TEXT NOT NULL,at INTEGER NOT NULL);
CREATE TRIGGER content_reads_no_update BEFORE UPDATE ON content_reads BEGIN SELECT RAISE(ABORT,'APPEND_ONLY_ACCESS_LOG'); END;
CREATE TRIGGER content_reads_no_delete BEFORE DELETE ON content_reads WHEN NOT EXISTS(SELECT 1 FROM trace_retention r WHERE r.tenant=OLD.tenant AND r.session=OLD.session AND r.expires < unixepoch('subsec')*1000) BEGIN SELECT RAISE(ABORT,'APPEND_ONLY_ACCESS_LOG'); END;
