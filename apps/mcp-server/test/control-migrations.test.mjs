import assert from 'node:assert/strict';
import test from 'node:test';
import { withControlDatabase } from './support/control-database.mjs';
import { controlMigrations, withControlTransaction } from '../src/auth/controlStore.ts';

test('two migrators install one ordered history, repeat safely, and refuse unknown or edited history', async () => {
  await withControlDatabase(async ({ first, second, migrate }) => {
    await Promise.all([migrate(first), migrate(second)]);
    const versions = () => first.query('SELECT name FROM kidbot.schema_migration ORDER BY name');
    assert.deepEqual((await versions()).rows.map(row => row.name),
      controlMigrations);
    await migrate(second);
    assert.equal((await versions()).rowCount, controlMigrations.length);
    await first.query("UPDATE kidbot.schema_migration SET sha256 = repeat('0', 64) WHERE name = '001_accounts.sql'");
    await assert.rejects(migrate(second), /migration history/i);
    assert.equal((await versions()).rowCount, controlMigrations.length);
  }, { migrateFirst: false });
});

test('a failed control transaction leaves no partial state visible to another instance', async () => {
  await withControlDatabase(async ({ first, second }) => {
    await first.query('CREATE TABLE rollback_probe (id integer PRIMARY KEY)');
    await assert.rejects(withControlTransaction(first, async client => {
      await client.query('INSERT INTO rollback_probe VALUES (1)');
      assert.equal((await second.query('SELECT id FROM rollback_probe')).rowCount, 0);
      throw new Error('synthetic interruption');
    }), /synthetic interruption/);
    assert.equal((await second.query('SELECT id FROM rollback_probe')).rowCount, 0);
  });
});

test('schema and denial epoch survive a database-server restart and migration replay', async () => {
  await withControlDatabase(async ({ first, restart, migrate }) => {
    const { rows: [parent] } = await first.query(`
      INSERT INTO kidbot.parent_account(state, jurisdiction, created_at_ms)
      VALUES ('onboarding','synthetic',0) RETURNING id`);
    await first.query("UPDATE kidbot.parent_account SET state='locked' WHERE id=$1", [parent.id]);
    const recovered = await restart();
    await migrate(recovered.first);
    const result = await recovered.second.query(
      'SELECT state, security_epoch FROM kidbot.parent_account WHERE id=$1', [parent.id]);
    assert.deepEqual(result.rows, [{ state: 'locked', security_epoch: '2' }]);
  }, { standalone: true });
});

test('a late DDL collision rolls back the entire migration batch', async () => {
  await withControlDatabase(async ({ first, second, migrate }) => {
    await first.query('CREATE SCHEMA kidbot; CREATE TABLE kidbot.outbox_event (legacy_id integer)');
    await assert.rejects(migrate(first), { code: '42P07' });
    const { rows: [state] } = await second.query(`SELECT
      to_regclass('kidbot.parent_account') AS parent,
      to_regclass('kidbot.schema_migration') AS ledger,
      to_regclass('kidbot.outbox_event')::text AS preexisting`);
    assert.deepEqual(state, { parent: null, ledger: null, preexisting: 'kidbot.outbox_event' });
  }, { migrateFirst: false });
});
