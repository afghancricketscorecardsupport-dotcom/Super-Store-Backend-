/**
 * First additive step toward multi-tenant identity.
 * This migration deliberately does not attach legacy business tables to tenants
 * or enable tenant login. Those changes require a separately audited migration.
 */
export const organizationIdentityMigration = `
  CREATE TABLE IF NOT EXISTS organizations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 160),
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
    status text NOT NULL DEFAULT 'active'
      CHECK (status IN ('active','suspended','closed')),
    subscription_status text NOT NULL DEFAULT 'trial'
      CHECK (subscription_status IN ('trial','active','past_due','cancelled','expired')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS organizations_status_created_idx
    ON organizations(status, created_at DESC);

  CREATE TABLE IF NOT EXISTS organization_owners (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
    email text NOT NULL CHECK (length(email) BETWEEN 3 AND 254),
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (organization_id, id),
    UNIQUE (organization_id, email)
  );

  CREATE INDEX IF NOT EXISTS organization_owners_email_idx
    ON organization_owners(lower(email));

  CREATE TABLE IF NOT EXISTS organization_sessions (
    token_hash char(64) PRIMARY KEY,
    organization_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT organization_sessions_owner_fk
      FOREIGN KEY (organization_id, owner_id)
      REFERENCES organization_owners(organization_id, id)
      ON DELETE CASCADE
  );

  CREATE INDEX IF NOT EXISTS organization_sessions_expiry_idx
    ON organization_sessions(expires_at);
  CREATE INDEX IF NOT EXISTS organization_sessions_org_owner_idx
    ON organization_sessions(organization_id, owner_id);
`;
