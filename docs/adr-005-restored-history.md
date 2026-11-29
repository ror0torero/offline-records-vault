# ADR 005 · Detect divergent restored history

**Status** Implemented. SQLite recovery and the HTTP preconditions passed locally. PostgreSQL migration and runtime tests require a live database.

A change cursor is a sequence number. Restoring a backup and accepting different changes can reuse that sequence. A device using that cursor could skip changes or send an edit based on a different history.

For each committed record operation, store a SHA-256 digest of the prior digest followed by the operation fingerprint. The first operation extends a fixed zero digest. The subscription response returns the digest for the last sequence delivered. The client sends it on subsequent pulls and before pushing queued operations. Writes validate the prefix within the same transaction as the edit. In PostgreSQL, the account lock orders both the change and digest.

The prefix allows a device to sync if the server has extended the same history. It pauses when the server is shorter or has a different history, including when both histories end with the same operation. Sync preserves pending edits when it pauses. An administrator can reopen the intended copy and reconcile pending edits manually.

The migration backfills existing journal rows without changing their sequences. Existing clients establish a digest on their first upgraded sync. The digest covers the record operation journal. Attachment integrity is handled by its separate file checksum.
