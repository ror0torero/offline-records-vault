import { randomBytes, randomUUID } from 'node:crypto';
import { credentialDigest } from './authorization.mjs';
import { grantRuntimeRole, issueDevice, migrate, openPostgresPool, revokeDevice } from './postgres-store.mjs';
import { isUuid } from './validation.mjs';

const [, , command, action, first, second] = process.argv;

async function run() {
  if (command === 'grant-runtime') {
    if (!action || first) throw new Error('Usage: npm run db:grant-runtime -- <existing-role>');
    const pool = await openPostgresPool(process.env.VAULT_DATABASE_URL);
    try {
      await grantRuntimeRole(pool, action);
      console.log('Vault runtime privileges granted.');
    } finally {
      await pool.end();
    }
    return;
  }

  if (command === 'migrate' || command === 'rollback') {
    if (action) throw new Error('Use npm run ' + (command === 'migrate' ? 'db:migrate' : 'db:rollback'));
    const pool = await openPostgresPool(process.env.VAULT_DATABASE_URL);
    try {
      console.log(await migrate(pool, command === 'migrate' ? 'up' : 'down') ? 'Migration applied.' : 'Schema already at target.');
    } finally {
      await pool.end();
    }
    return;
  }

  const newAccount = action === 'new-account';
  const label = (newAccount ? first : second)?.trim();
  const issuing = command === 'device' && label?.length > 0 && label.length <= 100 &&
    ((newAccount && !second) || (action === 'issue' && isUuid(first)));
  const revoking = command === 'device' && action === 'revoke' && isUuid(first) && !second;
  if (!issuing && !revoking) {
    throw new Error('Usage: npm run device -- new-account <label> | issue <account-id> <label> | revoke <device-id>');
  }
  const pool = await openPostgresPool(process.env.VAULT_DATABASE_URL);
  try {
    if (revoking) {
      console.log(await revokeDevice(pool, first) ? 'Device revoked.' : 'No active device changed.');
      return;
    }
    const credential = 'rv1_' + randomBytes(32).toString('base64url');
    const accountId = newAccount ? randomUUID() : first;
    const deviceId = randomUUID();
    await issueDevice(pool, { accountId, newAccount, deviceId, label, digest: credentialDigest(credential) });
    console.log(JSON.stringify({ accountId, deviceId, credential }, null, 2));
  } finally {
    await pool.end();
  }
}

try {
  await run();
} catch (error) {
  console.error(error.code ? 'Database operation failed (' + error.code + ').' : error.message);
  process.exitCode = 1;
}
