import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';

/** Callers perform external I/O only after the transaction commits. */
export async function withControlTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

export const controlMigrations = [
  '001_accounts.sql', '002_devices.sql', '003_work.sql', '004_identity.sql', '004_parent_entry.sql',
  '005_pairing.sql', '006_work_runtime.sql', '007_consent_ui.sql', '008_privacy.sql', '009_operations.sql',
] as const;

/** Explicit operator operation. The application never migrates a store at startup. */
export async function migrateControlDatabase(pool: Pool): Promise<void> {
  const scripts = await Promise.all(controlMigrations.map(async name => {
    const url = new URL(`./migrations/${name}`, import.meta.url);
    const sql = (await readFile(url, 'utf8')).replace(/\r\n/g, '\n');
    return { name, sql, sha256: createHash('sha256').update(sql).digest('hex') };
  }));

  await withControlTransaction(pool, async client => {
    // One migration transaction per database, including first-time schema creation.
    await client.query("SELECT pg_advisory_xact_lock(1864936201, 1)");
    await client.query('CREATE SCHEMA IF NOT EXISTS kidbot');
    await client.query(`
      CREATE TABLE IF NOT EXISTS kidbot.schema_migration (
        name text PRIMARY KEY,
        sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz NOT NULL DEFAULT transaction_timestamp()
      )
    `);
    const installed = await client.query<{name: string; sha256: string}>(
      'SELECT name, sha256 FROM kidbot.schema_migration ORDER BY name'
    );
    for (const [index, entry] of installed.rows.entries()) {
      const expected = scripts[index];
      if (!expected || expected.name !== entry.name || expected.sha256 !== entry.sha256) {
        throw new Error('Control migration history mismatch. Deployment requires operator review.');
      }
    }
    for (const script of scripts.slice(installed.rows.length)) {
      await client.query(script.sql);
      await client.query('INSERT INTO kidbot.schema_migration (name, sha256) VALUES ($1,$2)',
        [script.name, script.sha256]);
    }
  });
}
