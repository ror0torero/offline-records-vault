# ADR 004 · Resumable attachments

**Status** Implemented and verified against SQLite and PostgreSQL 18.

## Upload protocol

1. The browser computes a SHA-256 digest and stores the original file in an IndexedDB queue scoped to its account and device.
2. The client creates an upload using a UUID. Repeating the identical declaration returns the next byte offset. An upload reserves capacity when the server accepts the declaration.
3. The client sends chunks of up to 256 KiB in order. A retry of identical bytes is safe. A different chunk at an already committed index is rejected.
4. The server verifies size and SHA-256 over the committed bytes before making the attachment visible. Completion can be retried. Only complete attachments are listed or downloadable.

Incomplete uploads expire after 24 hours and are reclaimed when a new upload starts for that account. The local queue still holds the original file and can restart it. Download responses use an attachment disposition and generic binary content type.

## Browser scheduling

The browser starts one upload pass per active workspace after record sync has verified the server history. Uploads wait until the parent record is present in the device's synced state. Record sync can proceed while a chunk request is in flight. If the next record sync detects divergent history, the client stops starting new upload requests. Transient upload failures leave the file in IndexedDB for the next successful record sync pass.

## Storage choice

The database stores chunks alongside attachment metadata in the vault. This lets backup and restore preserve file bytes, records, and operation receipts together. Both databases enforce attachment-to-record ownership and cascade chunk deletion for abandoned uploads. PostgreSQL serializes quota changes and uploads per account with the same account lock used for sync. The cap is 8 MiB per file, 64 MiB and 100 files per account, and 32 MiB and 20 queued files per device.

The database backend has a bounded file size and buffers a file at completion or download. A higher-volume deployment would need object storage, cleanup jobs for abandoned uploads, and a measured change to the backup and recovery plan.
