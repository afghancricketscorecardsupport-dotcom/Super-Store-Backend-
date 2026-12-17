# Super Store: Optional Encrypted Cloud Backup Protocol

**Status:** Design specification only. This document does not claim that backup endpoints, object storage, encryption, or restore are implemented.

## 1. Goals and non-goals

Cloud backup is an optional convenience for protecting a device's local business database. It must never be required to open the app, complete a sale, receive stock, or use local reports.

This protocol is a backup/restore mechanism, not live multi-device synchronization. Restoring a snapshot on another device creates a copy of that point-in-time database; it does not merge concurrent changes.

The server stores encrypted backup objects and limited lifecycle metadata. It must not receive plaintext database files, plaintext backup keys, recovery passphrases, or local device secrets.

## 2. Trust boundaries

- The Windows or Android client creates and encrypts the backup locally.
- TLS protects transport, but transport encryption is not a substitute for client-side encryption.
- Object storage holds ciphertext only.
- PostgreSQL holds backup metadata only: opaque backup ID, authenticated organization ID, registered device ID, schema version, ciphertext size, ciphertext digest, timestamps, lifecycle state, and object-storage reference.
- The server derives organization scope from the authenticated session/device credential. Never trust an organization ID supplied in a request body as authorization.
- Logs, analytics, crash reports, and API errors must not contain database contents, passphrases, keys, or decrypted records.

## 3. Backup creation on the device

1. Require the owner to explicitly enable cloud backup and complete the recovery-key setup.
2. Create a transactionally consistent SQLite snapshot using SQLite's Online Backup API or an equivalent supported backup mechanism. Do not copy only the main .db file while WAL mode is active; committed data may still be in the WAL.
3. Run PRAGMA integrity_check against the snapshot and record the application schema version.
4. Generate a cryptographically secure random data-encryption key (DEK) for that backup.
5. Encrypt the snapshot on-device with an authenticated encryption scheme such as AES-256-GCM. Use a unique nonce per encryption key; never reuse a nonce with the same key.
6. Wrap the DEK locally for the device using the platform secure keystore. Also wrap it for recovery using a key derived from the owner's recovery secret with a versioned, memory-hard KDF such as Argon2id and a unique random salt. The recovery secret must be shown to the owner once and must be stored by the owner outside the device. The server receives only the wrapped DEK values, salt/KDF parameters, and ciphertext.
7. Compute a SHA-256 digest of the final encrypted object. Store the encryption format version, nonce, authentication tag (or the format's combined ciphertext/tag), salt, KDF parameters, wrapped-key data, and digest in the backup manifest.
8. Upload the encrypted object over TLS. Large objects may use multipart/resumable upload; every part must be associated with the same opaque backup ID and verified before finalization.
9. Mark the backup **Complete** only after the server confirms durable object storage and verifies the uploaded size and ciphertext digest. Until then show **Uploading** or **Failed**, never **Backed up**.

A local backup/export option must remain available even when cloud backup is disabled or unavailable.

## 4. Suggested lifecycle API contract

These are proposed contracts, not existing routes. Implement them only with authentication, organization isolation, object-storage policy, rate limits, and integration tests.

- POST /v1/backups: reserve an upload and submit manifest metadata; server returns an opaque backup ID and short-lived upload instructions.
- PUT to the returned object-storage upload target: upload ciphertext only.
- POST /v1/backups/{backupId}/complete: request finalization; server verifies object existence, size, and digest before setting state to Complete.
- GET /v1/backups: list only the authenticated organization's backup metadata.
- GET /v1/backups/{backupId}/download: authorize and return a short-lived download target for the ciphertext.
- DELETE /v1/backups/{backupId}: owner-authorized deletion with auditable lifecycle state and object cleanup.

Never accept arbitrary object-storage paths from clients. Use server-generated object keys and short-lived scoped upload/download credentials. Do not expose a public bucket.

## 5. Restore on a device

1. Require explicit owner authentication/authorization and selection of a specific completed restore point.
2. Download ciphertext to a temporary location; do not overwrite the live database during download.
3. Verify ciphertext size and SHA-256 digest against the trusted manifest.
4. Obtain the recovery secret from the owner when the device's secure-keystore copy is unavailable. Derive the recovery wrapping key using the manifest's versioned KDF parameters and unwrap the DEK locally.
5. Authenticate and decrypt locally. A failed authentication tag, incorrect recovery secret, or digest mismatch must stop restore without modifying the current database.
6. Check that the backup schema version is supported. If migration is required, migrate a temporary restored copy using tested, sequential migrations.
7. Run SQLite integrity checks and application-level invariants on the temporary database.
8. Show the owner the business identity, backup timestamp, source device, and consequences of replacing current local data. Require a separate confirmation.
9. Close database handles and atomically replace the live database using a platform-safe swap/rollback procedure. Preserve a pre-restore local safety copy until the restored database opens and passes post-restore checks.
10. Record the restore result locally and report it to the server when online. If offline, retain the local result and send it later without blocking the app.

A restore failure must leave the pre-restore live database usable.

## 6. Retention, deletion, and operational status

- Define a documented retention policy before launch (for example, configurable count/age limits); do not silently delete the only known-good backup.
- Keep incomplete uploads separate from completed restore points and expire abandoned uploads safely.
- Deletion must remove the object and metadata according to the published policy, with retryable cleanup and an auditable result.
- Display last successful backup time, source device, backup size, and status. Distinguish Disabled, Never backed up, Uploading, Complete, Failed, and Restore in progress.
- Do not promise continuous protection. Explain that only committed data included in a completed snapshot is protected.
- Provide a user-visible way to pause/disable cloud backup and delete cloud copies, subject to the retention/deletion policy.

## 7. Multi-device behavior and conflict safety

A backup is a point-in-time snapshot. It does not synchronize changes between two active devices and must not be marketed as live sync.

If optional multi-device sync is implemented later, it requires a separate protocol: device registration, durable outbox, stable operation IDs, server acknowledgements, per-device cursors, idempotent processing, organization-scoped authorization, and explicit conflict handling. Financial and inventory operations must not use blind last-write-wins.

## 8. Required security and release tests

Before enabling production cloud backup, test at minimum:

- Server/object storage cannot decrypt a backup and never receives plaintext keys or database bytes.
- Wrong recovery secret, altered ciphertext, altered manifest, truncated upload, and digest mismatch all fail safely.
- Interrupted uploads resume or fail without appearing as completed backups.
- Restore on a clean Windows install and clean Android install.
- Restore across supported app versions and a deliberately unsupported schema version.
- Failed restore preserves the existing live database.
- Organization A cannot list, upload into, download, or delete Organization B's backups, including by guessing backup IDs.
- Expired upload/download credentials and unauthorized requests are rejected.
- WAL-mode snapshots include all committed transactions and pass integrity checks.
- Backup deletion, retention, and storage cleanup are retryable and auditable.
- Core app workflows continue in airplane mode with cloud backup disabled or failing.

## 9. Implementation order

1. Complete local SQLite repositories, migrations, and local export/import.
2. Build and test the native Windows and Android local backup/restore paths.
3. Establish owner recovery-key UX and threat model review.
4. Implement authenticated organization/device identity and tenant isolation.
5. Add private object storage and the narrow backup lifecycle API.
6. Run security, restore, isolation, and failure-injection tests before enabling the feature for customers.

Until these gates pass, cloud backup must remain a documented future capability and must not be shown as operational in the product UI.
