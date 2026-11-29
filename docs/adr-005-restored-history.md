# ADR 005 · Detect divergent restored history

**Status** Implemented and verified against SQLite and PostgreSQL 18.

A change cursor is a sequence number. Restoring a backup and accepting different changes can reuse that sequence. A device using that cursor could skip changes or send an edit based on a different history.

For each committed record operation, store a SHA-256 digest of the prior digest followed by the operation fingerprint. The first operation extends a fixed zero digest. The subscription response returns the digest for the last sequence delivered. The client sends it on subsequent pulls and before pushing queued operations. Writes validate the prefix within the same transaction as the edit. In PostgreSQL, the account lock orders both the change and digest.

The prefix allows a device to sync if the server has extended the same history. It pauses when the server is shorter or has a different history, including when both histories end with the same operation. Sync preserves pending edits when it pauses. A user can export the pending edits and download queued files from the active device for manual reconciliation. Exports contain only saved operations and the projected records they affect. The private workspace uses the same account-and-device boundary for recovery as it does for editing.

The migration backfills existing journal rows without changing their sequences. Existing clients establish a digest on their first upgraded sync. Attachment declarations, chunks, completion, and discard can carry the same record-history prefix. Both stores verify the prefix inside the attachment write transaction. The browser pauses and retains queued bytes if a write reports different record history.

The prefix covers the record operation journal. A backup with the same journal can contain a different set of attachments. File checksums verify attachment contents, while backup and restore drills verify that published attachments are included.
