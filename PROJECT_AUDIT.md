# Super Store Backend — Project Audit & Architecture

**Updated:** 2026-12-17  
**Repository:** afghancricketscorecardsupport-dotcom/Super-Store-Backend-  
**Default branch:** main

## Verified state
The repository initially contained only a README. A Fastify + TypeScript API starter and this audit have since been committed. A PostgreSQL connection pool, readiness check, versioned schema migrations, single-owner setup/login/logout routes and CI workflow have been committed. The migrations have not been executed against a live database; CI results are pending.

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
2. Verify CI and execute migrations against the configured PostgreSQL database; complete owner account bootstrap and session security review.
3. Add tested product and inventory APIs, then transactional POS.
4. Add purchasing, customer balances, cash and accounting.
5. Publish OpenAPI contract for dashboard integration.
6. Add offline sync after core online invariants are tested.

## Limitations
The committed migrations define singleton owner/store records, foundational catalog, stock, sales, payment, audit and owner-session tables. They are not yet applied to a database. Initial owner authentication routes are committed but require CI, security review and integration tests. No business APIs or deployment are claimed complete.


## Latest implementation update

- Added owner-authenticated product listing and product creation endpoints:
  - `GET /api/v1/products?q=`
  - `POST /api/v1/products`
- Added stock adjustment endpoint:
  - `POST /api/v1/products/:id/stock-adjustments`
- Stock changes are append-only movements, protected by an idempotency key, wrapped in a database transaction and written to the audit log.
- Product money fields are accepted as decimal strings to avoid binary floating-point input.
- First-owner setup now requires the `x-owner-setup-secret` header matching `OWNER_SETUP_SECRET`; do not expose this secret in the dashboard or client bundle.
- These routes and migrations are committed to GitHub. No CI run result was returned for the latest commits, and no live database migration or deployment has been performed.


## Business data APIs added

- Categories: `GET/POST /api/v1/categories`.
- Suppliers: `GET/POST /api/v1/suppliers`.
- Customers: `GET/POST /api/v1/customers`.
- Purchasing: `GET/POST /api/v1/purchases`.
- Migration `0003_purchasing` adds purchases and purchase_items with decimal numeric columns and unique idempotency keys.
- Receiving a purchase inserts purchase lines, stock movements and an audit event in one PostgreSQL transaction. Duplicate product lines in one purchase request are rejected to keep per-product movement idempotency unambiguous.
- These APIs require the single owner's valid session. Decimal quantities and monetary values are accepted as strings.
- CI/build, database migration execution and live API tests remain unverified; do not treat this as production-ready yet.


## POS sales API added

- Added owner-authenticated endpoints: `GET /api/v1/sales`, `GET /api/v1/sales/:id`, and `POST /api/v1/sales`.
- Sale posting validates product/customer references, decimal-string quantities and prices, duplicate product lines, discounts, tax and optional initial payment.
- Each sale is posted in one PostgreSQL transaction: it locks products, checks available stock, records sale lines, decreases stock through append-only movements, optionally records a payment, and writes an audit event.
- Receipt numbers are generated uniquely; sale and payment commands require idempotency keys. Paid and outstanding amounts are derived from recorded payments rather than stored as mutable balances.
- Partial and unpaid sales are supported; unpaid amounts are represented as the outstanding balance. Initial payment methods: cash, card, bank, mobile and other.
- Implementation is committed but not yet build-tested, integration-tested, migrated against a live database, or deployed. Production readiness is not claimed.

- Added `POST /api/v1/sales/:id/payments` to receive later customer settlements against outstanding sale balances. The route locks the sale row, calculates the remaining balance from payment records, rejects overpayment and non-posted sales, records the payment and audit event atomically, and enforces an idempotency key.


## Sales returns and refunds API added

- Migration `0004_sales_returns` adds sale return headers, return lines and cash refund records with decimal numeric amounts and unique idempotency keys.
- Added owner-authenticated `GET /api/v1/sales/:id/returns` and `POST /api/v1/sales/:id/returns`.
- Return posting locks the original sale and sale lines, prevents returning more than the unreturned sold quantity, values returned items using their original sale unit price, and adds returned quantities back through append-only stock movements.
- Optional refunds are capped by both the returned goods value and net payments received on the original sale. Refund records and audit events are committed atomically with the return.
- These changes are committed but remain unverified by build, automated integration tests, or live database migration. No production deployment is claimed.


## Cash register module added

- Migration `0005_cash_register` creates cash-register sessions and append-only cash entries using PostgreSQL decimal numeric amounts.
- Owner-authenticated API endpoints:
  - `GET /api/v1/cash-register/current` — current open session and expected cash.
  - `GET /api/v1/cash-register/sessions` — recent session history.
  - `GET /api/v1/cash-register/sessions/:id/entries` — session ledger.
  - `POST /api/v1/cash-register/open` — open one session with opening float.
  - `POST /api/v1/cash-register/entries` — record manual cash-in or cash-out.
  - `POST /api/v1/cash-register/close` — close the session and calculate expected cash and over/short difference.
- Only one open session is allowed; opening and closing are transactional and idempotency keys are enforced. Important actions write audit events.
- POS cash payments, sale refunds and expenses are not yet automatically posted into this ledger; integration is a required next step. The module has not yet been build-tested, integration-tested, migrated against a live database, or deployed.


## POS and expense cash-ledger integration

- Cash POS payments at sale checkout and later customer settlements now create cash-in entries in the currently open register session in the same database transaction.
- Cash refunds for sale returns now create cash-out entries in the open register session. Cash transactions are rejected if no register session is open, preventing untracked drawer movements.
- Migration `0006_expenses` adds decimal-safe expense records and an index by creation time.
- Added owner-authenticated `GET /api/v1/expenses` and `POST /api/v1/expenses`.
- Cash expenses are posted to the open cash register as cash-out entries atomically with the expense and audit event. Non-cash expenses are recorded without changing the cash drawer.
- Idempotency replays for expense records compare key payload fields to prevent accidental reuse with different amounts or payment methods.
- Build, CI, live database migration and integration tests remain unverified. Cash register / expense APIs must not yet be treated as production-ready.


## Double-entry accounting foundation added

- Migration `0007_accounting_ledger` creates a chart of accounts and immutable journal headers/lines.
- Seeds core accounts for cash, bank, receivables, inventory, payables, tax payable, owner equity, sales, returns, cost of goods sold and operating expenses.
- Database deferred constraint triggers require every posted journal to contain at least two lines and balanced debit/credit totals. Journal entries and lines cannot be updated or deleted; corrections use reversal entries.
- Owner-authenticated endpoints:
  - `GET /api/v1/accounting/accounts`
  - `GET /api/v1/accounting/journals?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=100`
  - `GET /api/v1/accounting/trial-balance?as_of=YYYY-MM-DD`
  - `POST /api/v1/accounting/journals` for balanced manual entries
  - `POST /api/v1/accounting/journals/:id/reverse` to create an opposite journal
- This is the accounting ledger foundation only. POS, purchases, refunds and expenses have not yet been automatically posted into the general ledger. Inventory cost/COGS valuation, supplier settlements and tax treatment need dedicated event integration and validation.
- Migration, build, CI, automated tests and live database behavior remain unverified; this is not yet production-ready.
