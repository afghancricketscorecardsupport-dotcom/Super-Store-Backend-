# Super Store DB — Dedicated Company Infrastructure

## Decision

Every customer company receives an independently deployed backend service and an independently provisioned PostgreSQL database. Company business data is never stored in a shared tenant database.

This is a database-per-company AND backend-per-company model, not shared-schema multi-tenancy.

## Target topology

- **Platform control plane:** a small, separately secured service and database used only for company registration, licensing, provisioning state, service discovery, billing metadata, and support operations.
- **Company deployment:** one backend service instance per company, with its own deployment identity, environment variables, secret references, logs, health checks, and release status.
- **Company database:** one dedicated PostgreSQL database/project per company, with unique credentials and network/access policy. No company backend receives another company's database URL or credentials.
- **Clients:** Android and Windows clients authenticate against their company's assigned backend URL. The company identifier is resolved by the platform during onboarding; clients cannot select arbitrary database credentials or override tenant routing.

## Provisioning lifecycle

1. Create a pending company record in the control plane with a stable company ID and license state.
2. Provision a dedicated PostgreSQL project/database for that company.
3. Create a dedicated database role/credential with least privilege; store its URL only in the deployment secret manager.
4. Deploy a dedicated backend service from the approved release artifact and inject only that company's database secret.
5. Run versioned migrations against that company's database only.
6. Run health, schema-version, authentication, and isolation checks.
7. Assign a company-specific API hostname and publish the endpoint to the client onboarding flow.
8. Mark the company active only after every provisioning check succeeds. Failed provisioning must remain pending/failed and support safe retry/cleanup.

## Runtime and security invariants

- Each company backend has exactly one configured company database URL; no request parameter or header can change it.
- Business API SQL uses that service's local pool only. Never accept a database URL, schema name, company ID, or connection string from an untrusted client.
- The control plane cannot query company business tables as part of ordinary registration or licensing.
- Platform support access, if ever implemented, must be explicit, audited, time-limited, and separately authorized.
- Secrets must never be returned to clients, written to logs, or stored in source control.
- Database backups, restore points, migrations, retention, and deletion are managed independently per company.
- A company suspension disables its backend access without exposing or modifying another company's data.
- Android and Windows apps must use the same company-specific API endpoint and must not embed database credentials.

## Migration from the current prototype

The current branch contains a shared pool configured by one DATABASE_URL, a shared legacy owner account, and organization identity/session tables. That is not yet dedicated-per-company infrastructure.

Do not treat organization_id session checks or transaction-local RLS context as sufficient to meet this product requirement. The final architecture must move company identity/provisioning metadata into the control plane and give each company deployment its own database. The current shared organization endpoints must not be used as the production tenant-routing mechanism.

Before migration:
- inventory all existing routes and tables;
- decide whether existing prototype data belongs to a platform demo company or should be exported;
- build and test a repeatable per-company database bootstrap/migration pipeline;
- implement provisioning as an idempotent state machine;
- test that Company A's service cannot connect to Company B's database;
- test backup/restore and company offboarding independently;
- preserve the existing single-store installation path until a deliberate cutover is approved.

## Delivery phases

1. **Architecture and inventory:** document boundaries and classify control-plane versus company data.
2. **Provisioning control plane:** company registry, license state, deployment state, secret references, retryable provisioning jobs.
3. **Dedicated infrastructure adapter:** create database and backend service using provider APIs; never provision from a public unauthenticated endpoint.
4. **Company backend bootstrap:** migrations, health checks, owner setup, endpoint registration.
5. **Client onboarding:** resolve company endpoint securely and support switching only between companies the signed-in user is authorized to access.
6. **Operations:** per-company monitoring, backups, upgrades, suspension, restore, and deletion workflows.

## Release gate

No production multi-company launch until each company has a separate backend deployment and separate database, automated provisioning tests pass, secret isolation is verified, and restore/offboarding procedures are documented. This document does not authorize production provisioning, data migration, deployment, or deletion.
