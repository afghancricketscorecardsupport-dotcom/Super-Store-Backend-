# Super Store Backend — Project Audit & Architecture

**Updated:** 2026-12-17  
**Repository:** afghancricketscorecardsupport-dotcom/Super-Store-Backend-  
**Default branch:** main

## Verified state
The repository initially contained only a README. A Fastify + TypeScript API starter and this audit have since been committed. A PostgreSQL connection pool, readiness check and first schema migration have been committed. The migration has not been executed against a live database; build and integration tests have not yet been run.

## Confirmed product decision: single-owner system
The system is operated by **one owner/operator only**. Do not implement multi-user administration, employee login accounts, roles, permission matrices, invitations, memberships, or team management.

Provide one secure owner identity and one store/workspace. Keep authentication and session protection, but do not add RBAC. Business records can use a fixed owner/store context rather than generalized tenant membership.

## Backend architecture
- Node.js 22+, TypeScript and Fastify modular monolith.
- PostgreSQL as central source of truth.
- Versioned REST API documented with OpenAPI.
- SQLite on supported clients for offline operation, with explicit sync.
- Decimal-safe money handling; never store currency as binary floating-point.
- PostgreSQL transactions and constraints for financial and stock invariants.
- Immutable posted financial records; corrections use reversal/adjustment entries.
- Idempotency keys for checkout, payments and sync commands.
- Append-only audit events for important owner actions and financial changes.
- Migrations, backups, restore drills, structured logs, health checks and rate limits.
- Secrets supplied through environment variables/secret manager, never committed.

## Modules
1. Owner authentication and account recovery
2. Store profile, settings and preferences
3. Product catalog, categories, units and barcodes
4. Inventory ledger and stock movements
5. POS sales, line items, taxes, discounts and receipts
6. Returns, refunds and reversal workflows
7. Purchasing, suppliers and goods receiving
8. Customers, credit accounts and settlements
9. Cash drawer, expenses and reconciliation
10. Accounting journal and financial reports
11. Offline synchronization and conflict resolution
12. Audit, exports and administration (single-owner only)

## Offline synchronization
PostgreSQL remains authoritative. Clients may keep local SQLite data. Every offline command must have a stable device ID, unique operation/idempotency ID, timestamp and version. The server validates business invariants during sync. Conflicts must be explicit; financial postings must never be silently overwritten.

## Initial data areas
owner_account, store_settings, products, product_variants, categories, units, suppliers, customers, stock_locations, stock_movements, purchases, purchase_items, sales, sale_items, payments, refunds, cash_sessions, expenses, journal_entries, journal_lines, audit_events, devices, sync_operations.

This is a planning inventory, not an executed schema. Do not add roles, permissions, memberships or employee-user tables.

## Security and API standards
- Versioned routes such as /api/v1
- OpenAPI and request/response validation
- Secure owner password/session handling and optional MFA
- Rate limiting, secure headers, CORS allowlist and input validation
- Idempotent financial commands and transactional outbox where needed
- Automated tests for concurrency, stock invariants and balanced accounting

## Next steps
1. Connect a PostgreSQL instance and execute `npm run db:migrate`.
2. Implement secure single-owner authentication and account bootstrap.
3. Add tested product and inventory APIs, then transactional POS.
4. Add purchasing, customer balances, cash and accounting.
5. Publish OpenAPI contract for dashboard integration.
6. Add offline sync after core online invariants are tested.

## Limitations
The initial schema migration defines the singleton owner/store records and foundational catalog, stock, sales, payment and audit tables. It is committed but not yet applied to a database. This document does not claim authentication, business APIs, tests or deployment are complete.
