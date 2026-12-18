-- Control-plane database only. Never run this migration against a company business database.
-- This schema stores platform metadata and secret references, not company business records.
BEGIN;

CREATE TABLE IF NOT EXISTS platform_companies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  legal_name text NOT NULL CHECK (length(trim(legal_name)) BETWEEN 2 AND 200),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
  owner_contact_email text NOT NULL CHECK (length(owner_contact_email) BETWEEN 3 AND 254),
  lifecycle_status text NOT NULL DEFAULT 'pending'
    CHECK (lifecycle_status IN ('pending','provisioning','active','suspended','failed','closing','closed')),
  license_status text NOT NULL DEFAULT 'trial'
    CHECK (license_status IN ('trial','active','past_due','suspended','expired','cancelled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_companies_lifecycle_idx
  ON platform_companies(lifecycle_status, created_at DESC);

CREATE TABLE IF NOT EXISTS company_infrastructure (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL UNIQUE REFERENCES platform_companies(id) ON DELETE RESTRICT,
  backend_provider text NOT NULL,
  backend_service_ref text,
  backend_public_url text,
  backend_secret_ref text,
  database_provider text NOT NULL,
  database_instance_ref text,
  database_name text,
  database_secret_ref text,
  schema_version text,
  deployment_status text NOT NULL DEFAULT 'not_created'
    CHECK (deployment_status IN ('not_created','creating','ready','updating','failed','suspended','deleting')),
  provisioning_stage text NOT NULL DEFAULT 'pending'
    CHECK (provisioning_stage IN ('pending','provisioning_database','provisioning_backend','migrating','verifying','active','retryable_failed','failed','cancelled')),
  last_health_check_at timestamptz,
  last_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT company_backend_url_unique UNIQUE (backend_public_url),
  CONSTRAINT company_backend_ref_unique UNIQUE (backend_provider, backend_service_ref),
  CONSTRAINT company_database_ref_unique UNIQUE (database_provider, database_instance_ref)
);

CREATE TABLE IF NOT EXISTS provisioning_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES platform_companies(id) ON DELETE RESTRICT,
  operation text NOT NULL CHECK (operation IN ('provision','deploy','migrate','health_check','suspend','resume','backup','restore','offboard')),
  status text NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','succeeded','retryable_failed','permanent_failure','cancelled')),
  idempotency_key text NOT NULL UNIQUE,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts integer NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 20),
  available_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz,
  safe_error_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS provisioning_jobs_queue_idx
  ON provisioning_jobs(status, available_at, created_at)
  WHERE status IN ('queued','retryable_failure');

CREATE INDEX IF NOT EXISTS provisioning_jobs_company_idx
  ON provisioning_jobs(company_id, created_at DESC);

CREATE TABLE IF NOT EXISTS platform_audit_events (
  id bigserial PRIMARY KEY,
  actor_type text NOT NULL CHECK (actor_type IN ('system','platform_admin','automation')),
  actor_id text,
  company_id uuid REFERENCES platform_companies(id) ON DELETE RESTRICT,
  action text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success','failure','denied')),
  safe_metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS platform_audit_company_created_idx
  ON platform_audit_events(company_id, created_at DESC);

COMMIT;
