import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { access, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { after } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { createHermeticServiceContext } from '../../../../scripts/hermetic-service-env.mjs';
import { migrateControlDatabase } from '../../src/auth/controlStore.ts';

const runFile = promisify(execFile);
const windows = process.platform === 'win32';
let starting;

async function postgresBin(options) {
  const candidates = [];
  if (windows) {
    const installRoot = path.join(process.env.ProgramFiles || 'C:/Program Files', 'PostgreSQL');
    const versions = await readdir(installRoot).catch(() => []);
    for (const version of versions.filter(v => /^\d+$/.test(v)).sort((a, b) => Number(b) - Number(a))) {
      candidates.push(path.join(installRoot, version, 'bin'));
    }
  } else {
    const { stdout } = await runFile('pg_config', ['--bindir'], options);
    candidates.push(stdout.trim());
  }
  for (const bin of candidates) {
    const suffix = windows ? '.exe' : '';
    if (await access(path.join(bin, 'initdb' + suffix)).then(() => true, () => false)) return bin;
  }
  throw new Error('Control store integration tests require local PostgreSQL server binaries.');
}

async function loopbackPort() {
  const socket = net.createServer();
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', resolve);
  });
  const { port } = socket.address();
  await new Promise((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return port;
}

// Each test process owns one scratch cluster. Each case gets a fresh database and two independent pools.
// No connection URL, dotenv file, existing service or PG* credential is used to choose a target.
async function startCluster() {
  const context = await createHermeticServiceContext();
  const { cwd, env } = context;
  const options = { cwd, env, windowsHide: true, timeout: 60000 };
  const data = path.join(cwd, 'data');
  const passwordFile = path.join(cwd, 'init-password');
  const password = randomBytes(32).toString('hex');
  const user = 'kidbot_store_test';
  let stop;
  try {
    const bin = await postgresBin(options);
    const command = (name, args) => runFile(path.join(bin, name + (windows ? '.exe' : '')), args, options);
    const port = await loopbackPort();
    await writeFile(passwordFile, password, { flag: 'wx', mode: 0o600 });
    await command('initdb', ['-D', data, '--no-sync', '--locale=C', '--encoding=UTF8',
      '--auth=scram-sha-256', '--username=' + user, '--pwfile=' + passwordFile]);
    await rm(passwordFile);
    const serverOptions = ['-h 127.0.0.1', '-p ' + port];
    if (!windows) serverOptions.push("-c unix_socket_directories=''");
    // postgres can inherit pg_ctl's pipe handles on Windows even after pg_ctl exits.
    // No pipe or cwd in the scratch directory should be held by the detached server.
    const start = () => new Promise((resolve, reject) => {
      const ctl = spawn(path.join(bin, windows ? 'pg_ctl.exe' : 'pg_ctl'),
        ['-D', data, '-l', path.join(cwd, 'postgres.log'), '-o', serverOptions.join(' '),
          '-w', '-t', '30', 'start'],
        { cwd: bin, env, stdio: 'ignore', windowsHide: true });
      ctl.once('error', reject);
      ctl.once('exit', code => code === 0 ? resolve() : reject(new Error('Scratch PostgreSQL startup failed')));
    });
    stop = () => command('pg_ctl', ['-D', data, '-m', 'fast', '-w', 'stop']);
    await start();
    const settings = { host: '127.0.0.1', port, user, password, ssl: false,
      application_name: 'kidbot_synthetic_store', connectionTimeoutMillis: 5000,
      options: '-c statement_timeout=15000 -c lock_timeout=10000' };
    let running = true;
    let admin = new pg.Pool({ ...settings, database: 'postgres' });
    const shutDown = async () => {
      if (!admin.ended) await admin.end();
      if (running) await stop();
      running = false;
    };
    const snapshot = async (source, target) => {
      const backup = path.join(cwd, 'snapshot-' + randomUUID() + '.dump');
      const connection = ['--host=127.0.0.1', '--port=' + port, '--username=' + user, '--no-password'];
      // Only the isolated child process receives the cluster-generated password.
      const clientTool = (name, args) => runFile(path.join(bin, name + (windows ? '.exe' : '')), args,
        {...options, env: {...env, PGPASSWORD: password}});
      await clientTool('pg_dump', [...connection, '--format=custom', '--file=' + backup, '--dbname=' + source]);
      return async () => {
        await clientTool('pg_restore', [...connection, '--single-transaction', '--exit-on-error', '--no-owner',
          '--dbname=' + target, backup]);
      };
    };
    return { settings, snapshot, get admin() { return admin; }, restart: async () => {
      await shutDown();
      await start();
      running = true;
      admin = new pg.Pool({ ...settings, database: 'postgres' });
    }, close: async () => {
      await shutDown();
      await context.cleanup();
    } };
  } catch (error) {
    if (stop && await access(path.join(data, 'postmaster.pid')).then(() => true, () => false)) await stop();
    await context.cleanup();
    throw error;
  }
}

after(async () => {
  const cluster = await starting?.catch(() => undefined);
  if (cluster) await cluster.close();
});

export async function withControlDatabase(work, { migrateFirst = true, standalone = false } = {}) {
  const cluster = await (standalone ? startCluster() : (starting ??= startCluster()));
  const { settings } = cluster;
  let database = 'case_' + randomUUID().replaceAll('-', '');
  const ownedDatabases = new Set([database]);
  const newPool = () => new pg.Pool({ ...settings, database });
  let first = newPool();
  let second = newPool();
  const restart = async () => {
    if (!standalone) throw new Error('Restart requires an exclusively owned scratch cluster');
    await Promise.all([first.end(), second.end()]);
    await cluster.restart();
    first = newPool();
    second = newPool();
    return { first, second };
  };
  try {
    await cluster.admin.query('CREATE DATABASE ' + database);
    if (migrateFirst) await migrateControlDatabase(first);
    const snapshot = async () => {
      const target = 'restored_' + randomUUID().replaceAll('-', '');
      const restore = await cluster.snapshot(database, target);
      return async () => {
        // The restored copy has no connection to the source and no prior migration.
        await cluster.admin.query('CREATE DATABASE ' + target);
        ownedDatabases.add(target);
        await restore();
        await Promise.all([first.end(), second.end()]);
        database = target;
        first = newPool();
        second = newPool();
        return {first, second};
      };
    };
    return await work({ first, second, migrate: migrateControlDatabase, restart, snapshot });
  } finally {
    try {
      await Promise.all([first, second].filter(pool => !pool.ended).map(pool => pool.end()));
      if (!standalone) for (const owned of ownedDatabases) await cluster.admin.query('DROP DATABASE IF EXISTS ' + owned);
    } finally {
      if (standalone) await cluster.close();
    }
  }
}
