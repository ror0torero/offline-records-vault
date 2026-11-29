import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { applyOperation } from '../public/domain.mjs';
import { RequestError } from './validation.mjs';
import { attachmentStore } from './attachments.mjs';
import { emptyDigest, nextDigest, verifyPrefix } from './sync-digest.mjs';

const PAGE_SIZE = 100;

export async function openPostgresPool(connectionString) {
  if (!connectionString) throw new Error('Set VAULT_DATABASE_URL for PostgreSQL mode.');
  let pg;
  try {
    pg = (await import('pg')).default;
  } catch (error) {
    if (error.code === 'ERR_MODULE_NOT_FOUND') {
      throw new Error('Install the PostgreSQL client with npm install before starting PostgreSQL mode.');
    }
    throw error;
  }
  const pool = new pg.Pool({
    connectionString,
    application_name: 'records-vault',
    connectionTimeoutMillis: 3000,
    statement_timeout: 8000,
  });
  pool.on('error', (error) => {
    console.error(JSON.stringify({ level: 'error', event: 'idle_database_connection', code: error.code ?? error.name }));
  });
  return pool;
}

async function withTransaction(pool, run) {
  const client = await pool.connect();
  let discard;
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      discard = rollbackError;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export async function migrate(pool, direction) {
  if (direction !== 'up' && direction !== 'down') throw new Error('Invalid migration direction.');
  const migrations = [
    ['001_initial', 'vault.accounts'],
    ['002_browser_sessions', 'vault.browser_sessions'],
    ['003_attachments', 'vault.attachments'],
    ['004_sync_digests', 'vault.change_digests'],
  ];
  if (direction === 'down') migrations.reverse();
  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(294017607)');
    let changed = false;
    for (const [migration, table] of migrations) {
      const { rows: [{ existing }] } = await client.query('SELECT to_regclass($1) AS existing', [table]);
      if ((direction === 'up' && existing) || (direction === 'down' && !existing)) continue;
      const sql = await readFile(new URL('../db/' + migration + '.' + direction + '.sql', import.meta.url), 'utf8');
      await client.query(sql);
      changed = true;
    }
    return changed;
  });
}

export async function openPostgresStore(connectionString) {
  return createPostgresStore(await openPostgresPool(connectionString));
}

export async function grantRuntimeRole(pool, name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new Error('Use an existing lowercase PostgreSQL role name.');
  }
  const role = '"' + name + '"';
  await withTransaction(pool, async (client) => {
    const { rows: [candidate] } = await client.query(`
      SELECT rolcanlogin AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls
        OR pg_has_role(candidate.oid, namespace.nspowner, 'MEMBER')) AS eligible
      FROM pg_roles AS candidate CROSS JOIN pg_namespace AS namespace
      WHERE candidate.rolname = $1 AND namespace.nspname = 'vault'
    `, [name]);
    if (!candidate?.eligible) throw new Error('Use a dedicated login role without administrator privileges after migrating.');
    await client.query(`
      GRANT USAGE ON SCHEMA vault TO ${role};
      GRANT SELECT, UPDATE (head) ON vault.accounts TO ${role};
      GRANT SELECT (id, account_id, credential_digest, expires_at, revoked_at) ON vault.devices TO ${role};
      GRANT SELECT, INSERT, DELETE ON vault.browser_sessions TO ${role};
      GRANT SELECT, INSERT, UPDATE (snapshot) ON vault.records TO ${role};
      GRANT SELECT, INSERT ON vault.changes, vault.field_versions, vault.change_digests TO ${role};
      GRANT SELECT, INSERT, DELETE, UPDATE (received, completed_at) ON vault.attachments TO ${role};
      GRANT SELECT, INSERT ON vault.attachment_chunks TO ${role};
    `);
  });
}

async function digestAt(client, accountId, sequence) {
  if (sequence === 0) return emptyDigest;
  const { rows: [row] } = await client.query(
    'SELECT digest FROM vault.change_digests WHERE account_id = $1 AND seq = $2',
    [accountId, sequence],
  );
  return row?.digest;
}

// The account lock lasts through commit and serializes record and attachment writes.
async function lockAccountHead(client, accountId) {
  const { rows: [account] } = await client.query('SELECT head FROM vault.accounts WHERE id = $1 FOR UPDATE', [accountId]);
  if (!account) throw new RequestError(401, 'device_unauthorized', 'The vault account is unavailable.');
  return Number(account.head);
}

async function verifyWritePrefix(client, accountId, head, prefix) {
  if (prefix) verifyPrefix(prefix.cursor, head, prefix.digest, await digestAt(client, accountId, prefix.cursor));
}

export function createPostgresStore(pool) {
  async function write(accountId, operation, prefix) {
    const payload = JSON.stringify(operation);
    const fingerprint = createHash('sha256').update(payload).digest('hex');
    return withTransaction(pool, async (client) => {
      const head = await lockAccountHead(client, accountId);
      await verifyWritePrefix(client, accountId, head, prefix);

      const { rows: [previous] } = await client.query(
        'SELECT seq, fingerprint FROM vault.changes WHERE account_id = $1 AND operation_id = $2',
        [accountId, operation.id],
      );
      if (previous) {
        if (previous.fingerprint !== fingerprint) {
          throw new RequestError(409, 'idempotency_conflict', 'This operation key was already used for different data.');
        }
        return { operationId: operation.id, sequence: Number(previous.seq) };
      }

      const { rows: [record] } = await client.query(
        'SELECT snapshot FROM vault.records WHERE account_id = $1 AND id = $2',
        [accountId, operation.recordId],
      );
      if (operation.kind === 'create' && record) {
        throw new RequestError(409, 'record_exists', 'This record already exists.');
      }
      if (operation.kind === 'edit' && !record) {
        throw new RequestError(409, 'missing_record', 'Sync the record creation before sending edits.');
      }
      const fields = Object.keys(operation.changes);
      const versionIds = fields.flatMap((field) => operation.changes[field].observed.map((id) => ({ field, id })));
      if (versionIds.length) {
        const { rows: [{ found }] } = await client.query(`
          SELECT count(*)::integer AS found
          FROM unnest($3::text[], $4::uuid[]) AS observed(field, id)
          JOIN vault.field_versions AS v
            ON v.account_id = $1 AND v.record_id = $2 AND v.field = observed.field AND v.operation_id = observed.id
        `, [accountId, operation.recordId, versionIds.map(({ field }) => field), versionIds.map(({ id }) => id)]);
        if (found !== versionIds.length) {
          throw new RequestError(409, 'unknown_version', 'An edit referenced an unknown version of this field.');
        }
      }

      const sequence = head + 1;
      const snapshot = JSON.stringify(applyOperation(record?.snapshot, operation));
      await client.query(`
        INSERT INTO vault.records (account_id, id, snapshot) VALUES ($1, $2, $3)
        ON CONFLICT (account_id, id) DO UPDATE SET snapshot = excluded.snapshot
      `, [accountId, operation.recordId, snapshot]);
      await client.query(`
        INSERT INTO vault.changes (account_id, seq, operation_id, record_id, fingerprint, operation, snapshot)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [accountId, sequence, operation.id, operation.recordId, fingerprint, payload, snapshot]);
      await client.query(`
        INSERT INTO vault.field_versions (account_id, record_id, field, operation_id)
        SELECT $1::uuid, $2::uuid, field, $3::uuid FROM unnest($4::text[]) AS fields(field)
      `, [accountId, operation.recordId, operation.id, fields]);
      const digest = nextDigest(await digestAt(client, accountId, head), fingerprint);
      await client.query('INSERT INTO vault.change_digests (account_id, seq, digest) VALUES ($1, $2, $3)',
        [accountId, sequence, digest]);
      await client.query('UPDATE vault.accounts SET head = $2 WHERE id = $1', [accountId, sequence]);
      return { operationId: operation.id, sequence };
    });
  }

  async function pull(accountId, after, expectedDigest) {
    const { rows } = await pool.query(`
      SELECT account.head, anchor.digest AS anchor, change.seq, change.operation_id, change.snapshot, change.digest
      FROM vault.accounts AS account
      LEFT JOIN vault.change_digests AS anchor ON anchor.account_id = account.id AND anchor.seq = $2
      LEFT JOIN LATERAL (
        SELECT entry.seq, entry.operation_id, entry.snapshot, witness.digest FROM vault.changes AS entry
        JOIN vault.change_digests AS witness ON witness.account_id = entry.account_id AND witness.seq = entry.seq
        WHERE entry.account_id = account.id AND entry.seq > $2 ORDER BY entry.seq LIMIT $3
      ) AS change ON true
      WHERE account.id = $1 ORDER BY change.seq
    `, [accountId, after, PAGE_SIZE + 1]);
    if (!rows.length) throw new RequestError(401, 'device_unauthorized', 'The vault account is unavailable.');
    const anchor = after === 0 ? emptyDigest : rows[0].anchor;
    verifyPrefix(after, Number(rows[0].head), expectedDigest, anchor);
    const changes = rows[0].seq === null ? [] : rows;
    const events = changes.slice(0, PAGE_SIZE).map((row) => ({
      sequence: Number(row.seq),
      operationId: row.operation_id,
      record: row.snapshot,
      digest: row.digest,
    }));
    const last = events.at(-1);
    return { events, cursor: last?.sequence ?? after, cursorDigest: last?.digest ?? anchor, more: changes.length > PAGE_SIZE };
  }

  return {
    forAccount(accountId) {
      return {
        attachments: postgresAttachments(pool, accountId),
        write: (operation, prefix) => write(accountId, operation, prefix),
        pull: (after, digest) => pull(accountId, after, digest),
        async history(recordId) {
          const { rows } = await pool.query(`
            SELECT seq, operation, snapshot FROM vault.changes
            WHERE account_id = $1 AND record_id = $2 ORDER BY seq DESC LIMIT 50
          `, [accountId, recordId]);
          return rows.map((row) => ({ sequence: Number(row.seq), operation: row.operation, record: row.snapshot }));
        },
      };
    },
    async findDevice(digest) {
      const { rows: [device] } = await pool.query(`
        SELECT id AS "deviceId", account_id AS "accountId" FROM vault.devices
        WHERE credential_digest = $1 AND revoked_at IS NULL AND expires_at > statement_timestamp()
      `, [digest]);
      return device ?? null;
    },
    async startBrowserSession({ id, digest, deviceDigest, previousDigest, duration }) {
      return withTransaction(pool, async (client) => {
        const { rows: [session] } = await client.query(`
          WITH device AS (
            SELECT id, account_id, expires_at FROM vault.devices
            WHERE credential_digest = $3 AND revoked_at IS NULL AND expires_at > statement_timestamp()
          ), created AS (
            INSERT INTO vault.browser_sessions (id, device_id, token_digest, expires_at)
            SELECT $1::uuid, id, $2::bytea,
              LEAST(expires_at, statement_timestamp() + make_interval(secs => $4::double precision))
            FROM device RETURNING id, device_id, expires_at
          )
          SELECT created.id, device.account_id AS "accountId", created.device_id AS "deviceId",
            created.expires_at AS "expiresAt"
          FROM created JOIN device ON device.id = created.device_id
        `, [id, digest, deviceDigest, duration]);
        if (!session) return null;
        await client.query(`
          DELETE FROM vault.browser_sessions WHERE token_digest = $1
            OR (device_id = $2 AND expires_at <= statement_timestamp())
        `, [previousDigest, session.deviceId]);
        return session;
      });
    },
    async findBrowserSession(digest) {
      const { rows: [session] } = await pool.query(`
        SELECT session.id, device.account_id AS "accountId", device.id AS "deviceId", session.expires_at AS "expiresAt"
        FROM vault.browser_sessions AS session JOIN vault.devices AS device ON device.id = session.device_id
        WHERE session.token_digest = $1 AND session.expires_at > statement_timestamp()
          AND device.revoked_at IS NULL AND device.expires_at > statement_timestamp()
      `, [digest]);
      return session ?? null;
    },
    async endBrowserSession(digest) {
      await pool.query('DELETE FROM vault.browser_sessions WHERE token_digest = $1', [digest]);
    },
    async ready() {
      await pool.query(`
        SELECT (SELECT head FROM vault.accounts LIMIT 1),
          (SELECT id FROM vault.browser_sessions LIMIT 1),
          (SELECT id FROM vault.attachments LIMIT 1),
          (SELECT seq FROM vault.change_digests LIMIT 1)
      `);
    },
    close: () => pool.end(),
  };
}

function postgresAttachments(pool, accountId) {
  async function run(client, operation) {
    const iterator = operation();
    let result = iterator.next();
    while (!result.done) {
      const [sql, values] = result.value;
      let index = 0;
      const { rows } = await client.query(sql.replaceAll('?', () => '$' + ++index), values);
      result = iterator.next(rows);
    }
    return result.value;
  }

  return attachmentStore({
    accountId,
    namespace: 'vault.',
    read: (operation) => run(pool, operation),
    write: (operation, prefix) => withTransaction(pool, async (client) => {
      const head = await lockAccountHead(client, accountId);
      await verifyWritePrefix(client, accountId, head, prefix);
      return run(client, operation);
    }),
  });
}

export async function issueDevice(pool, { accountId, newAccount, deviceId, label, digest }) {
  await withTransaction(pool, async (client) => {
    if (newAccount) await client.query('INSERT INTO vault.accounts (id) VALUES ($1)', [accountId]);
    await client.query(`
      INSERT INTO vault.devices (id, account_id, label, credential_digest) VALUES ($1, $2, $3, $4)
    `, [deviceId, accountId, label, digest]);
  });
}

export async function revokeDevice(pool, deviceId) {
  const result = await pool.query(
    'UPDATE vault.devices SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL',
    [deviceId],
  );
  return result.rowCount > 0;
}
