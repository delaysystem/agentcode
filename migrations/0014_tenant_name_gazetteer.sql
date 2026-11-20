-- Tenant-scoped name gazetteer for lowercase PII anchoring. Values are sealed
-- with the agentcode state key (AES-GCM, AAD = tenant:record id); no plaintext
-- names are ever stored. Scoped by (tenant, org) so one org cannot read another.
CREATE TABLE IF NOT EXISTS tenant_name_gazetteer (
  tenant TEXT NOT NULL,
  org_id TEXT NOT NULL,
  sealed TEXT NOT NULL,
  updated INTEGER NOT NULL,
  PRIMARY KEY (tenant, org_id)
);
