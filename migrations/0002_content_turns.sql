CREATE TABLE session_turns (
  tenant TEXT NOT NULL,
  session TEXT NOT NULL,
  turn INTEGER NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY (tenant, session, turn)
);
CREATE INDEX session_turns_session ON session_turns(tenant,session);
