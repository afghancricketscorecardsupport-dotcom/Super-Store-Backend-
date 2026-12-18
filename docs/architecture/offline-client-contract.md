# Offline-first client and API contract

## Product invariant

The Windows desktop and Android applications are local-first installed products. Internet access is not a prerequisite for opening the app, signing in with a locally valid owner credential, or performing ordinary business operations. Network access is used only for optional device synchronization and backup/restore transport. Do not introduce online-only dependencies into core workflows.

## Local source of truth

- Each installation owns a separate SQLite database in its private application data directory (Windows) or private internal app storage (Android).
- Products, categories, customers, suppliers, purchases, sales, sale returns, stock movements, cash sessions, expenses, accounting journals, receipts, settings and reports must read/write locally.
- Every posted business operation must commit its business rows, stock/cash/accounting effects, audit event and sync-outbox event in one local SQLite transaction.
- Use stable device-generated UUID/ULID identifiers, integer minor units for money, explicit quantity precision, UTC timestamps plus business timezone, and parameterized SQL.
- Posted financial and stock records are immutable. Corrections use linked returns, reversals or adjustments. Never silently apply last-write-wins to posted records.
- App startup and all core screens must work with airplane mode enabled.

## Online responsibilities (only)

1. Optional synchronization of queued device operations to the company's dedicated backend and receipt of authorized changes from other devices.
2. Optional encrypted backup upload, restore-point listing and restore download.
3. No online dependency for product lookup, checkout, receipt generation, stock adjustment, accounting, local reports, or ordinary app startup.

## Device synchronization contract

- Sync is asynchronous and must never block local writes or navigation.
- The local outbox stores immutable operation IDs, entity IDs, operation type, schema version, creation time and payload reference. Do not place secrets in the outbox.
- The server scopes every operation to the authenticated company and registered device; it never trusts a company ID, database URL, or tenant selector supplied by the client.
- The server persists processed operation IDs and returns the original acknowledgement for retries. A client marks an operation acknowledged only after a durable server response.
- Retry transient network failures with bounded exponential backoff and jitter. Preserve queued operations across app restarts and power loss.
- Use server sequence/cursor values for pull progress; do not rely on device clocks to establish global ordering.
- Duplicate delivery must be harmless. Validate operation schema and business invariants server-side.
- Posted sale, payment, stock and journal conflicts must be quarantined for explicit reconciliation. Do not silently discard or overwrite either posted event.
- Show pending, syncing, synced and conflict states honestly. Offline queue growth must be visible and storage limits handled safely.

## Backup and restore contract

- Backup is separate from synchronization. A backup is a point-in-time recovery snapshot, not a merge mechanism.
- Cloud backup is opt-in. Local backup/export remains available without an account or network.
- Create a consistent SQLite snapshot, run integrity checks, encrypt on the device, then upload over TLS. Never upload plaintext database files or encryption/recovery keys.
- Keep multiple immutable restore points. An interrupted upload cannot replace the latest verified backup.
- Restore into a temporary database; verify checksum/authentication, decrypt locally, validate schema compatibility and SQLite integrity, then require explicit owner confirmation before atomic replacement.
- Preserve a pre-restore safety copy. Never merge snapshots automatically.
- Display the exact last confirmed backup timestamp and distinguish local backup from cloud backup.

## Offline license and owner access

- A previously issued, signed license/entitlement and owner session policy must be verifiable locally using pinned public-key material; no private signing key is shipped in either client.
- Do not require a network request on every launch or transaction. License expiry/renewal policy must be represented in the signed entitlement and enforceable offline.
- If online renewal is required by the commercial policy, use a documented grace period and never lock out access to local export/backup solely because the service is unreachable. Define emergency recovery before release.
- Do not store plaintext passwords or server credentials in SQLite. Use OS-protected secure storage for device secrets.

## Dedicated company infrastructure boundary

Each customer company still has its own backend deployment and its own PostgreSQL database. Device-local SQLite is separate from that company cloud database. Sync and backup endpoints must resolve only to the authenticated company's assigned backend. The platform control plane stores licensing/provisioning metadata only and is not a business-data API.

## Acceptance tests (release blocking)

- Install, launch, sign in using a valid local entitlement, create and edit a draft, post a sale, print/save a receipt, receive stock, record a return, close cash, and view reports with all network interfaces disabled.
- Restart the app offline and verify all committed records remain present and correct.
- Kill the process/power during a transaction; verify SQLite atomicity and recovery.
- Queue operations offline, reconnect, and verify exactly-once effects under repeated delivery and retry.
- Test out-of-order delivery, duplicate delivery, device clock drift, schema-version mismatch and conflicting posted financial/stock events.
- Create encrypted local/cloud backups, interrupt uploads, restore a selected snapshot, and verify integrity and audit history.
- Verify Windows and Android data files are in private app storage and secrets are not present in logs, exports or source control.
- Verify one company's backend credentials cannot access another company's database.

## Current implementation status

This contract is a requirement, not evidence that all features are implemented. Existing local SQLite schema/repository foundations must be connected to tested native adapters and UI workflows. Android must have its own tested private SQLite adapter. Sync transport, encrypted backup service, offline entitlement verification, and end-to-end recovery tests remain separate implementation gates.
