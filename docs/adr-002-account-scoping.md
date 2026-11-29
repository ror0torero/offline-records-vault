# ADR 002 · Account-scoped PostgreSQL sync

**Status** Implemented. The live PostgreSQL integration test requires a disposable database.

## Context

A device may submit an operation multiple times, and multiple devices can sync in parallel. A cursor must never skip a change that commits after a reader has moved past its sequence. Each account needs an independent history and an authorization boundary.

## Decision

- A provisioned device sends an opaque bearer credential. The server resolves its digest to an active device and scopes all data queries to that account. Database constraints keep records, journal entries, and field versions in the same account. A revoked credential is rejected on its next authorization check.
- Each write locks the account row, checks the idempotency receipt and observed field versions, then persists the new snapshot, journal entry, and account head in one transaction. Writers for other accounts can progress concurrently. A pull reads the head and the page from one statement snapshot.
- The PostgreSQL schema migration applies inside a transaction with an advisory lock. The matching down migration removes the schema. Use a dedicated database and use the rollback in disposable test environments.

## Trade-offs

Serializing commits per account bounds write throughput for a busy account, which is acceptable for a personal vault and should be measured under sync bursts. Application-level account scoping is paired with account-qualified foreign keys. Production deployment still needs a least-privilege runtime role and stronger isolation controls. Provisioned credentials support an API client today. The browser needs its own authenticated session flow before serving private records.
