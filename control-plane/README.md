# Control plane foundation

This directory is for a separately deployed platform control plane and a separately provisioned control-plane PostgreSQL database.

## Non-negotiable boundary

- This database contains company registry, licensing, deployment references, provisioning jobs, and audit metadata only.
- It must never contain company products, stock, customers, sales, payments, accounting entries, or receipts.
- `backend_secret_ref` and `database_secret_ref` are secret-manager reference identifiers only. Never store raw tokens, passwords, or connection strings in these columns.
- Each company receives a distinct backend service and distinct PostgreSQL instance/database. The company backend receives only its own database credential.
- The control plane must not proxy normal business API traffic or share its DB connection pool with a company backend.

## Migration

Apply `migrations/0001_control_plane.sql` only to a newly created, dedicated control-plane PostgreSQL database. Do not apply it to the current prototype database or any company's business database.

## Provisioning job contract

The worker must claim queued jobs transactionally (for PostgreSQL, use `FOR UPDATE SKIP LOCKED`), enforce the unique idempotency key, and make every provider operation retry-safe. Store provider resource IDs and secret references only after successful creation. Never log provider credentials or connection strings.

Suggested order for a provision job:

1. Create a dedicated database/project.
2. Create a least-privilege database credential and store it in the secret manager.
3. Create a dedicated backend service and inject only that company's secret reference/value through the provider's secret mechanism.
4. Deploy a pinned release artifact.
5. Run company database migrations against that company's database.
6. Verify backend health and database readiness.
7. Persist the company-specific API URL and mark infrastructure/company active.
8. On failure, mark the job retryable or permanent and leave the company inactive. Cleanup only resources tagged with the same company ID and provisioning operation ID.

No provider adapter is implemented by this schema alone. Provider credentials, resource creation, and production provisioning must be implemented and tested separately.

## Pure provisioning state machine

`src/domain/provisioning.mjs` defines allowed company/job transitions, stable
operation idempotency keys, and an allow-listed public job summary. It has no
database or provider access by design.

Run its isolated unit tests from the repository root:

```sh
node --test control-plane/test/provisioning.test.mjs
```

A production worker must still add transactional job claiming, persistent
state updates, provider adapters, secret-manager integration, observability,
and integration tests before it can provision any company infrastructure.

## Provider-independent provisioning worker

`src/workers/provision-company.mjs` implements the ordered orchestration through
injected provider/repository ports. It creates the database first, stores its
credential through a secret-manager port, creates a company-specific backend,
deploys a pinned release, applies migrations, checks health, and only then
marks the company active.

This is intentionally not wired to Render, Neon, a real control-plane database,
or a secret manager. Provider adapters must reconcile by stable idempotency keys,
and repository methods must use transactions/optimistic locking. A failed job
leaves the company inactive; automatic destructive cleanup is deliberately
excluded.

Run all isolated control-plane tests:

```sh
node --test control-plane/test/*.test.mjs
```

## Persistence mapping

Keep the customer-facing company lifecycle (`pending`, `provisioning`,
`active`, etc.) separate from the technical `company_infrastructure.provisioning_stage`.
The worker's technical stages belong in `provisioning_stage`; the repository
adapter must map `retryable_failed` to the matching schema value. Job statuses
use the same `retryable_failed` spelling as the domain state machine. Do not
mark the platform company active until the worker's final health check passes.
