CREATE TABLE vault.attachments (
  account_id uuid NOT NULL,
  id uuid NOT NULL,
  record_id uuid NOT NULL,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 160),
  size integer NOT NULL CHECK (size BETWEEN 0 AND 8388608),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  received integer NOT NULL DEFAULT 0 CHECK (received BETWEEN 0 AND size),
  created_at bigint NOT NULL,
  completed_at bigint,
  PRIMARY KEY (account_id, id),
  FOREIGN KEY (account_id, record_id) REFERENCES vault.records (account_id, id)
);

CREATE INDEX attachments_record ON vault.attachments (account_id, record_id, created_at, id);

CREATE TABLE vault.attachment_chunks (
  account_id uuid NOT NULL,
  attachment_id uuid NOT NULL,
  chunk_number integer NOT NULL CHECK (chunk_number BETWEEN 0 AND 31),
  bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 262144),
  PRIMARY KEY (account_id, attachment_id, chunk_number),
  FOREIGN KEY (account_id, attachment_id) REFERENCES vault.attachments (account_id, id) ON DELETE CASCADE
);
