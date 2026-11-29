CREATE TABLE vault.browser_sessions (
  id uuid PRIMARY KEY,
  device_id uuid NOT NULL REFERENCES vault.devices(id) ON DELETE CASCADE,
  token_digest bytea NOT NULL UNIQUE CHECK (octet_length(token_digest) = 32),
  expires_at timestamptz NOT NULL
);

CREATE INDEX browser_sessions_device_expiry ON vault.browser_sessions (device_id, expires_at);
