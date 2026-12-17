# Multi-tenant architecture

## Product model

Super Store is a multi-tenant commercial product. Each customer organization receives an isolated workspace. The platform operator manages subscriptions and organization lifecycle; an organization's owner manages only that organization's business data.

The initial account model intentionally supports one primary owner per organization. Staff accounts, invitations, teams, and role-based access control are out of scope until explicitly requested.

## Required isolation boundary

Every tenant-owned row must carry a non-null `organization_id` referencing `organizations.id`. This includes products, categories, customers, suppliers, stock movements, purchases, sales, sale items, payments, returns, cash register sessions and entries, expenses, chart of accounts, journal entries and lines, supplier payments, audit events, and settings.

Every request must resolve the organization from a verified server-side session. Never accept an organization ID from a request body, query string, or untrusted header as the authorization boundary.

All reads, writes, joins, aggregates, exports, background jobs, and offline synchronization operations must be scoped to the authenticated organization. Child-resource joins must verify that both records belong to the same organization.

## Required security controls

1. Organization registration creates the organization and its primary owner atomically.
2. Login identifies an organization using its unique slug plus owner email and password, or an equivalent verified organization-selection flow.
3. Sessions store both owner identity and organization identity. The organization status is checked on every authenticated request.
4. PostgreSQL Row-Level Security should be enabled and forced on tenant-owned tables as defense in depth. The application must set the tenant context transaction-locally and must not use unscoped pooled queries.
5. Unique business keys (SKU, barcode, receipt number, idempotency key, account code, etc.) must be organization-scoped where appropriate.
6. Foreign keys between tenant-owned records must prevent cross-organization references.
7. Platform-operator controls must be separate from organization-owner routes and must not expose tenant business data by default.
8. Automated isolation tests must create two organizations and prove that neither can read, mutate, infer, or reference the other's records.

## Migration safety

The existing database is single-tenant. Its records must be assigned to a dedicated legacy organization before multi-tenant login is enabled. This is a data migration and must be reviewed against a database backup on a staging database first.

Do not run a tenant migration against production until:
- every tenant-owned table and query has been audited;
- authentication and session scoping are implemented;
- tenant-aware uniqueness and foreign keys are migrated;
- RLS policies and transaction-local tenant context are tested;
- backup and rollback procedures are verified.

## Delivery sequence

1. Organization schema, registration, owner identity, organization-scoped sessions.
2. Request context and tenant-aware database transaction helper.
3. Tenant-scoped CRUD and report queries for every module.
4. RLS, composite constraints, and automated cross-tenant security tests.
5. Dashboard registration, organization selection, settings, and subscription lifecycle.
6. Staging migration, backup/restore rehearsal, and production rollout.

## Current implementation status

This file is the target architecture specification. The current API remains single-tenant until the complete isolation boundary above is implemented and tested. Adding `organization_id` columns alone is not sufficient and must not be treated as a secure multi-tenant release.
