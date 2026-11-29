CREATE SCHEMA vault;

CREATE TABLE vault.accounts (
  id uuid PRIMARY KEY,
  head bigint NOT NULL DEFAULT 0 CHECK (head BETWEEN 0 AND 9007199254740991)
);

CREATE TABLE vault.devices (
  id uuid PRIMARY KEY,
  account_id uuid NOT NULL REFERENCES vault.accounts(id),
  label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 100),
  credential_digest bytea NOT NULL UNIQUE CHECK (octet_length(credential_digest) = 32),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '30 days'),
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);

CREATE TABLE vault.records (
  account_id uuid NOT NULL REFERENCES vault.accounts(id),
  id uuid NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (account_id, id)
);

CREATE TABLE vault.changes (
  account_id uuid NOT NULL,
  seq bigint NOT NULL CHECK (seq BETWEEN 1 AND 9007199254740991),
  operation_id uuid NOT NULL,
  record_id uuid NOT NULL,
  fingerprint text NOT NULL CHECK (char_length(fingerprint) = 64),
  operation jsonb NOT NULL,
  snapshot jsonb NOT NULL,
  PRIMARY KEY (account_id, seq),
  UNIQUE (account_id, operation_id),
  UNIQUE (account_id, record_id, operation_id),
  FOREIGN KEY (account_id, record_id) REFERENCES vault.records(account_id, id)
);

CREATE TABLE vault.field_versions (
  account_id uuid NOT NULL,
  record_id uuid NOT NULL,
  field text NOT NULL CHECK (field IN ('title', 'notes', 'renewalDate')),
  operation_id uuid NOT NULL,
  PRIMARY KEY (account_id, record_id, field, operation_id),
  FOREIGN KEY (account_id, record_id, operation_id)
    REFERENCES vault.changes(account_id, record_id, operation_id)
);

CREATE INDEX changes_record_sequence ON vault.changes (account_id, record_id, seq DESC);
