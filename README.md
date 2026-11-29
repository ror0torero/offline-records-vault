# Offline-First Records Sync & Recovery

The first milestone is a local, sample-data workspace that demonstrates how two devices can edit a personal record offline, synchronize in either order, and review both values if they conflict. Devices can also create new metadata records while offline.

## Run the demo

Install Node.js 24.9 or later, then run from this directory.

```sh
npm start
```

In Windows PowerShell, use `npm.cmd start` and `npm.cmd test` if script execution blocks `npm.ps1`. The application uses Node's built-in HTTP server and SQLite support. The default database is `data/vault.sqlite`.

1. Open [Device A](http://127.0.0.1:4173/?device=a) and [Device B](http://127.0.0.1:4173/?device=b) in separate tabs. Wait for both to show **Up to date**.
2. Click **Simulate offline** in each tab. Change the sample record's notes to a different value on each device and save both.
3. Click **Reconnect** on each device. Then use **Sync now** on Device A. Both notes will be available to review.
4. Select **Keep this version** on Device A. After saving, sync Device B and confirm it shows the same resolution.
5. To try offline reload as well, open the demo once with networking available so the service worker can cache the app. Then disable the network from DevTools and refresh.

The two device choices maintain separate IndexedDB state in the same browser. The application supports real disconnection after its first online load. The simulated mode only pauses the selected device's sync.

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

See the [OpenAPI specification](openapi.yaml) and [sync decision record](docs/adr-001-sync.md).

## Verification

Run `npm test` from the project directory to verify the domain logic, SQLite persistence, and HTTP API. The suite covers reconnect order, concurrent same-field edits, independent-field merges, stale conflict resolution, restart persistence, receipt replay, invalid ancestry, pagination, stale client responses, and input validation. CI runs the same suite.

The browser smoke check used two tabs in simulated offline mode. It verified that a queued edit survives a reload, both versions appear after reconnecting, and the selected resolution reaches both devices.

The test timings are smoke checks. Record workload, client count, database size, machine, and p95 sync latency when publishing a load benchmark.

## Release scope

This milestone runs on localhost and uses sample metadata. It prepares the following release milestones.

1. **Database and identity.** Add PostgreSQL with commit-ordered change visibility, account isolation, device authorization, and migration and restore drills.
2. **Attachments and recovery.** Add resumable object uploads, integrity checks before publication, version recovery, and asynchronous processing. Define retention and recovery targets before deploying.
3. **Release validation.** Add localization, WCAG 2.1 AA verification with screen-reader and keyboard testing, low-bandwidth testing, a seeded container setup, staging rollback, trace and metric export, and reproducible load tests.
