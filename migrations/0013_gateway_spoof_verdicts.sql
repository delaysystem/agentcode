-- B5 spoof-verdict persistence: per-session genesis verdicts from
-- verifyTurnContext, written by proxy-turn session-create onto the pin row.
-- Key NAMES + match booleans ONLY — never values (values are Salesforce
-- IDs). JSON shape: {"verified":["EndUserId",...],"matched":{"EndUserId":false}}.
-- NULL on legacy rows and non-proxy pins (the webhook path never verifies).
ALTER TABLE gateway_conversations ADD COLUMN spoof_verdicts TEXT;
