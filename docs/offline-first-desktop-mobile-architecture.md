# Super Store: Offline-First Desktop and Mobile Architecture

## Product decision

Super Store is a native-installable product for Windows and Android. There is no customer-facing website and no browser-based admin dashboard in the product scope. A backend API may exist only as a supporting service for optional online capabilities; it is not a web application.

## Operating model

- Windows: installable desktop application with a local SQLite database.
- Android: installable Android application with a local SQLite database.
- Core business workflows must work without an internet connection: point of sale, purchases, stock, customers, suppliers, cash register, expenses, accounting, returns, and local reports.
- The local database is the operational source of truth while offline.
- Online features are limited to explicit needs: account/license validation, encrypted backup and restore, optional sync between a user's devices, software updates, and optional subscription/payment verification.
- The app must never block core sales or stock operations merely because the network is unavailable.
- A single installation is usable without creating a cloud account, subject to the product's licensing policy. Online identity is required only for features that genuinely need it.

## Client technology

- Windows: Tauri 2 desktop shell, React + TypeScript UI, SQLite local persistence. The deliverable is a signed Windows installer, not a website.
- Android: React Native application with SQLite local persistence and native Android packaging.
- Share API contracts and domain rules where practical, but keep platform storage adapters and native integrations explicit.
- Do not make the Windows or Android UI dependent on a continuously available Fastify server.

## Local data and security

- Each installed business workspace has its own local database and organization identity.
- Use SQLite transactions for every multi-step financial or inventory operation.
- Store money as integer minor units where currency precision permits, or use exact decimal arithmetic; never use binary floating-point for accounting.
- Use append-only stock movements, posted journal entries, and audit events. Correct posted financial records by reversal/adjustment, not destructive edits.
- Protect local database files with OS-level file permissions and encrypted storage where supported; keep encryption keys in Windows Credential Manager/DPAPI and Android Keystore, never in source code.
- Do not store passwords, session tokens, or encryption keys in plaintext.
- Provide a user-controlled local backup and a tested restore workflow. Cloud backup is optional and must be encrypted in transit and at rest.

## Sync model

- Sync is optional and asynchronous. The local app must continue to operate while sync is paused or failing.
- Use a durable outbox/change log with stable operation IDs, idempotent server processing, retry with backoff, and explicit sync status.
- Do not blindly last-write-wins financial or inventory records. Use immutable transactions and deterministic conflict handling; unresolved conflicts must be surfaced for review.
- Server-side sync must scope every record to the authenticated organization. Organization IDs must be derived from verified credentials, not client-supplied tenant IDs.
- Keep a per-device cursor and server acknowledgements so reconnecting does not duplicate sales, payments, or stock movements.
- Do not sync secrets or local encryption keys to the server.

## Backend responsibilities

The Fastify/PostgreSQL service is a supporting sync/licensing/backup API only. It must not be required for local POS or core accounting. Keep endpoints narrow and versioned. Add tenant isolation, device registration, idempotency, audit, backup lifecycle, and subscription verification only when each is implemented and tested end-to-end.

## Delivery and acceptance criteria

1. Windows installer starts and supports all core workflows in airplane mode.
2. Android app starts and supports all core workflows in airplane mode.
3. Restarting either app offline preserves all committed local data.
4. A failed sync never loses or duplicates local operations.
5. Reconnect sync is idempotent and conflict-safe.
6. Local backup can be restored on a clean installation.
7. No customer-facing website or web dashboard is required or shipped.
8. CI builds and tests Windows and Android targets independently; release artifacts are signed where possible.

## Scope control

Do not deploy a public web frontend. Do not migrate the current single-tenant PostgreSQL schema into multi-tenant production until the local-first data model and sync security design are reviewed. The previous multi-tenant helper/identity experiment is not a production-ready tenant boundary.
