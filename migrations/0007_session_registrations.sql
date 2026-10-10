CREATE TABLE session_registrations (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL,
  session TEXT NOT NULL,
  locator TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires INTEGER NOT NULL
);
CREATE INDEX session_registrations_session ON session_registrations(tenant,session);
