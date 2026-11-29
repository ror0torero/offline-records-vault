# ADR 001 · Preserve concurrent edits at field level

**Status** Accepted for the initial local milestone.

## Context

Device A and Device B can start from the same record and save offline. The system must keep both changes when authors edit the same field concurrently, let different fields merge, and tolerate a client retry after the server commits.

## Decision

Represent each changed field as a value and the immutable operation IDs the author observed for that field. Apply a change by removing the observed IDs from the active set and adding the new value. Operations are accepted only once their observed versions exist on the same record and field. A resolution is a normal edit that observes every version displayed to the resolver. If another version becomes available concurrently, it stays active.

Store the current snapshot, version references, change sequence, and idempotency fingerprint in one SQLite transaction. Keep immutable operations for history. The browser persists local edits before attempting sync and removes an edit from its queue after observing it on the server feed.

## Trade-offs and staging requirements

- Last-write-wins would simplify storage and could silently discard edits. Field-level conflict preservation retains author intent and limits conflicts to overlapping changes.
- Storing historical snapshots simplifies replay and increases storage per edit. Measure this cost before moving to retention, snapshots plus deltas, or log compaction.
- SQLite gives the local demo durable, serialized writes. In a PostgreSQL deployment, sequence allocation on its own cannot guarantee commit order across concurrent transactions. Use a commit-ordered feed, such as per-account cursor allocation while holding a transactional lock, and test readers spanning concurrent commits.
- The local demo trusts a loopback origin and one sample account. Identity, data isolation, credential storage, and recovery from a restored database with a divergent history are release requirements.
