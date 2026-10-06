CREATE TABLE invocation_sessions (
  tenant TEXT NOT NULL,
  key TEXT NOT NULL,
  session TEXT,
  created INTEGER NOT NULL,
  PRIMARY KEY(tenant,key)
);
CREATE INDEX invocation_sessions_session ON invocation_sessions(tenant,session);
