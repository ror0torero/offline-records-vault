# Offline-First Records Sync & Recovery

The local browser demo shows how two devices can edit a personal record offline, synchronize in either order, and review both values if they conflict. Records support resumable file attachments. The PostgreSQL workspace adds browser sign-in, separate accounts, and revocable device credentials. The SQLite demo includes a verified snapshot and restore command.

## Run the demo

Install Node.js 24.9 or later, then run from this directory.

```sh
npm start
```

In Windows PowerShell, use `npm.cmd start` and `npm.cmd test` if script execution blocks `npm.ps1`. The application uses Node's built-in HTTP server and SQLite support. The default database is `data/vault.sqlite`.

For a containerized demo, run `docker compose up --build --wait`. Open the same localhost address. Docker Compose publishes the demo on loopback and keeps its SQLite files in a named volume.

1. Open [Device A](http://127.0.0.1:4173/?device=a) and [Device B](http://127.0.0.1:4173/?device=b) in separate tabs. Wait for both to show **Up to date**.
2. Click **Simulate offline** in each tab. Change the sample record's notes to a different value on each device and save both.
3. Click **Reconnect** on each device. Then use **Sync now** on Device A. Both notes will be available to review.
4. Select **Keep this version** on Device A. After saving, sync Device B and confirm it shows the same resolution.
5. To try offline reload as well, open the demo once with networking available so the service worker can cache the app. Then disable the network from DevTools and refresh.

The two device choices maintain separate IndexedDB state in the same browser. The application supports real disconnection after its first online load. The simulated mode only pauses the selected device's sync.

The [reviewer walkthrough](docs/demo.md) shows offline edits, file recovery, and conflict resolution using synthetic data. It includes an isolated Docker Compose run and an accessibility walkthrough.

Choose **हिन्दी** from **Language** for a Hindi interface. Saved records and queued changes stay on their device when the language changes. Record titles, notes, and file names are kept as entered.

### Recover a recent version

Select a record and choose **Load recent versions** while connected. Expand a version and restore an eligible field. The restore creates a new edit in the local sync queue and retains the existing history. If a different device edits the same field before the restore arrives, both values can be reviewed as a conflict.

### Attach a file offline

1. Select an existing record. Click **Simulate offline**, choose a file up to 8 MiB and click **Add attachment**.
2. Confirm it says **Waiting to upload**. In demo mode, a reload keeps the queued file on that device.
3. Click **Reconnect**. The attachment panel updates when verification completes. A second device can retrieve it after syncing or opening the record online.

The client resumes from the server's next committed byte offset after an interruption. It keeps its file until the server confirms completion. Published files can be downloaded online and are included in database snapshots. See [ADR 004](docs/adr-004-resumable-attachments.md) for quotas, integrity checks, and expiry.

Record edits can sync while a file is uploading. The attachment panel shows when uploads are active or interrupted. After a temporary upload failure, the browser tries again on the next successful record sync. **Sync now** can start that check immediately.

Attachment writes from the browser carry its last synced record cursor and digest. If the server has older or divergent record history, it refuses the write and the browser keeps the file queued. After the intended database is available again, **Sync now** checks its history and resumes the upload.

### Recover local changes

Open **Recover local changes** and choose **Export pending edits** to download a readable JSON file with the saved operations still waiting to sync and the device's projected values for the affected records. Use it to review and re-enter changes if the original server history is unavailable. Keep the download private because it contains readable record data.

Choose **Save local copy** next to a queued file to retrieve its original bytes directly from this device. Both downloads preserve the sync queue. They work offline in the demo, and in the private workspace while the current account is still unlocked.

## Architecture

```mermaid
flowchart TD
    A["Device A browser and IndexedDB"]
    B["Device B browser and IndexedDB"]
    S["Node.js sync API"]
    D["SQLite records, versions and change log"]
    A <-->|Mutations and change feed| S
    B <-->|Mutations and change feed| S
    S <-->|Atomic writes and ordered reads| D
```

```mermaid
sequenceDiagram
    participant A as Device A
    participant B as Device B
    participant API as Sync API
    participant DB as SQLite
    Note over A,B: Both edit notes from version V1 while offline
    A->>API: Submit A1 referencing V1
    API->>DB: Commit A1 and receipt
    API-->>A: A1 sequence
    B->>API: Submit B1 referencing V1
    API->>DB: Commit B1 and retain A1
    API-->>B: B1 sequence
    A->>API: Read changes after cursor
    API-->>A: Record containing A1 and B1
    A->>API: Submit resolution referencing A1 and B1
    API->>DB: Commit resolution and preserve history
```

- **Local persistence.** Saving writes an operation to IndexedDB before the UI confirms it. The browser overlays pending edits on confirmed records and keeps each edit until its receipt is reflected in the change feed.
- **Deterministic conflicts.** Each field keeps its current candidate values. An edit supersedes the versions it observed. An unseen concurrent value stays available for review. Edits to independent fields merge naturally.
- **Transactional idempotency.** The operation UUID identifies both the mutation and the receipt. Replaying the same canonical payload returns the prior sequence. Changing the payload under that UUID yields a conflict. Version validation, materialized records, and the change log commit together.
- **Bounded reads.** Clients pull changes in pages of up to 100. History returns up to the latest 50 revisions for a record. The app retries transient errors with bounded exponential backoff and jitter.
- **Sync during edits.** A save that arrives during an active sync schedules an immediate pass after the current successful pass. A transient failure keeps the retry backoff.
- **Restored history checks.** Devices remember a digest for the history they have seen. The server checks that digest during reads and writes. If a restored database has different history at the same cursor, the vault pauses sync and keeps the local queue.

See the [OpenAPI specification](openapi.yaml), [sync decision record](docs/adr-001-sync.md), and [restored history decision record](docs/adr-005-restored-history.md).

## Private workspace with PostgreSQL

Use a dedicated PostgreSQL database. Set `VAULT_DATABASE_URL` in your environment to its connection URL and keep it out of Git. Install the database driver and provision two devices for the same account.

```sh
npm install --include=optional
npm run db:migrate
npm run device -- new-account "Device A"
npm run device -- issue <account-id> "Device B"
npm start
```

Issuance prints the account ID, device ID, and credential. Save the credential in a local secret store or terminal environment. The database retains only its SHA-256 digest. A credential expires after 30 days and can be revoked with `npm run device -- revoke <device-id>`. Open [the private workspace](http://127.0.0.1:4173/private/) and sign in with the credential. Use separate browser profiles to try simultaneous devices. Tabs in a single profile share a session and lock when it changes.

An open private workspace can queue edits while offline. Reloading or reopening it requires an online session check. Sign-out keeps queued edits in the account and device’s browser storage, so they can sync after the same device signs in again. Local IndexedDB data remains accessible to the owner of that browser profile. Use a dedicated profile and synthetic records during development. See [ADR 003](docs/adr-003-browser-sessions.md) for session behavior and deployment requirements.

For a quick API check in PowerShell, pass an issued credential through the `VAULT_DEVICE_TOKEN` environment variable.

```powershell
Invoke-RestMethod 'http://127.0.0.1:4173/api/sync?after=0' `
  -Headers @{ Authorization = "Bearer $env:VAULT_DEVICE_TOKEN" }
```

Use the [OpenAPI specification](openapi.yaml) for write requests. The server binds to loopback. The two modes have separate databases. The migration rollback removes the entire vault schema and its data. Use it with a disposable database during verification. See [ADR 002](docs/adr-002-account-scoping.md) for account boundaries and cursor ordering.

### Dedicated PostgreSQL runtime role

Run migrations and device administration with the database owner connection. Have a database administrator provision a fresh login role for the application without administrative privileges or inherited grants. With the owner connection still in `VAULT_DATABASE_URL`, run `npm run db:grant-runtime -- vault_runtime`, using the name of that login role. Set the app's `VAULT_DATABASE_URL` to the runtime connection before starting it. Keep the owner connection separate for maintenance.

The runtime role can serve sessions, sync, history, and attachments. Database grants reserve device administration and schema changes for the owner. The API enforces account isolation for user requests.

## SQLite backup and restore drill

The snapshot command takes a consistent SQLite backup, checks its integrity, and publishes a new file in an existing directory on a filesystem supporting hard links. It refuses to overwrite an existing file.

```sh
npm run snapshot -- data/vault.sqlite data/vault-backup.sqlite
npm run snapshot -- data/vault-backup.sqlite data/vault-restored.sqlite
```

For a restore drill, start a separate demo on a fresh origin with `VAULT_DATABASE` set to the restored file and `VAULT_PORT` set to a different port. This keeps the drill independent of existing browser cursors and unsent changes. Tests verify that attachments, history, and idempotency receipts survive the restore. If an existing device reports different server history, keep its local browser data until you can reconcile its queued changes against the intended database. The upgrade records the digest the first time an older client syncs, so verify the intended database before connecting an older device after a restore.

## Verification

Run `npm test` from the project directory to verify the domain logic, SQLite persistence, recovery, and HTTP API. The suite covers reconnect order, concurrent edits, stale conflict resolution, restart persistence, receipt replay, invalid ancestry, pagination, input validation, and account scoping at the API boundary.

The PostgreSQL suite requires `VAULT_TEST_DATABASE_URL` pointing to a **disposable empty database**. Its test login needs to be able to create a role for the runtime grants test. The suite creates and rolls back the vault schema. It checks cursor publication, account isolation, credential expiry and revocation, attachment integrity, history-digest migration, and restricted runtime grants. CI provides a disposable PostgreSQL 18 service.

Run `npm ci`, then `npx playwright install chromium` and `npm run test:browser`. Set `VAULT_BROWSER_CHANNEL=msedge` to use an installed Microsoft Edge. To exercise the private browser flow against PostgreSQL, set `VAULT_BROWSER_DATABASE_URL` to a **disposable empty database**. The browser tests cover offline reload, conflicting edits, version recovery, Hindi at a 320-pixel viewport, and account switching.

The keyboard test exercises the skip link, visible focus, record editing and saving, version history, and manual sync. The slow-network test verifies a 640 KiB attachment byte for byte in Chromium with 256 Kibit/s upload, 512 Kibit/s download, and 300 ms of emulated latency. Both the first upload chunk and the download must take more than eight seconds. The client gives upload chunks 15 seconds and downloads six minutes while ordinary API requests retain an eight-second deadline.

To reproduce a sync race, the browser suite holds the final change-feed request open while saving an edit. It checks that the edit reaches the server before the normal polling interval. GitHub Actions checks module syntax and dependency advisories, and retains browser traces on failure.

A separate browser test holds a chunk request open, checks that an unrelated record edit reaches the database, then interrupts the request. It retries the upload and verifies the downloaded bytes.

The rollback test reconnects an in-progress upload to an older record history and verifies that the server refuses the chunk. It then reconnects to the intended database and verifies the completed file byte for byte.

The two-device test exports pending edits and downloads a queued file after an offline reload. It verifies the recovered data and confirms that both items can still sync. The private browser test verifies account scoping for these recovery actions.

Automated tests for attachments check the browser client's upload protocol, a lost acknowledgment after a committed chunk, server restart, content verification, cross-account isolation, and SQLite restore. Browser shell tests verify that both entry points serve their module graphs and that the demo service worker covers the public modules.

### PostgreSQL backup and restore drill

Set `VAULT_DRILL_SOURCE_URL` and `VAULT_DRILL_TARGET_URL` to two separate **disposable empty databases** on localhost. Put `pg_dump` and `pg_restore` on your path or set `VAULT_PG_BIN` to their directory. Run `npm run test:recovery`. The drill seeds a synthetic record, backs it up, edits the source after the backup, and restores into the target. It verifies the earlier record and history, the exact attachment bytes, the original write receipt, and the device registration. It also verifies that the restored database rejects an upload carrying the newer record cursor. It removes the synthetic schemas after the run.

### Performance and observability

See the [benchmark workloads and measured results](docs/benchmark.md) for record-only SQLite and PostgreSQL with concurrent uploads and downloads. The local `/metrics` endpoint serves aggregate HTTP duration histograms grouped by operation and response class. It excludes record IDs, account IDs, file names, request contents, and credentials. Each response includes a request ID for correlating server errors.

## Release scope

Version 1.0.0 is the portfolio release. The loopback demo uses synthetic data. The release candidate passed hosted CI, and a manual Windows Narrator spot check covered the Notes field, save confirmation, and export status in Edge. See the [reviewer walkthrough](docs/demo.md) for the check and its scope.

1. **Identity and storage.** A public deployment needs HTTPS, OIDC-backed sessions, and a policy for private data cached on devices.
2. **Capacity and recovery.** A higher-volume deployment needs a representative staging load test. If attachments move to object storage, the deployment also needs scheduled cleanup and a recovery drill covering both stores.
3. **Operations.** Run the staging deploy and rollback drills before accepting real user data.
