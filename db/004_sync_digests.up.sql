CREATE TABLE vault.change_digests (
  account_id uuid NOT NULL,
  seq bigint NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (account_id, seq),
  FOREIGN KEY (account_id, seq) REFERENCES vault.changes (account_id, seq) ON DELETE CASCADE
);

WITH RECURSIVE prefixes AS (
  SELECT account_id, seq,
    encode(sha256(convert_to(repeat('0', 64) || fingerprint, 'UTF8')), 'hex') AS digest
  FROM vault.changes WHERE seq = 1
  UNION ALL
  SELECT changes.account_id, changes.seq,
    encode(sha256(convert_to(prefixes.digest || changes.fingerprint, 'UTF8')), 'hex')
  FROM prefixes
  JOIN vault.changes AS changes ON changes.account_id = prefixes.account_id AND changes.seq = prefixes.seq + 1
)
INSERT INTO vault.change_digests (account_id, seq, digest)
SELECT account_id, seq, digest FROM prefixes;
