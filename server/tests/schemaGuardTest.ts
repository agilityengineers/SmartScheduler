/**
 * Checks on the boot-time schema guard (server/schemaGuard.ts).
 *
 * Reproduces the production fault it was written for - a `bookings` table with
 * no `external_id` column, which made /api/contacts, /api/contacts/stats,
 * /api/user-bookings and /api/analytics/overview return HTTP 500 - and pins
 * that the guard repairs it, and that an unrepairable database stops the boot.
 *
 * Run with:  DATABASE_URL=postgres://... npx tsx server/tests/schemaGuardTest.ts
 *
 * Needs a real Postgres, but is safe to point at any database: everything
 * happens inside a throwaway schema that is dropped at the end.
 */
import pkg from 'pg';
import {
  ensureSchema, findSchemaDrift, enforceSchema, expectedTables, hasDrift,
} from '../schemaGuard';
import { getTableConfig } from 'drizzle-orm/pg-core';

const { Client } = pkg;

let failures = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

async function errorOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

async function main(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.error('schemaGuardTest needs DATABASE_URL pointing at a Postgres database.');
    process.exitCode = 2;
    return;
  }

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const scratch = `schema_guard_test_${Date.now()}`;
  const savedEnv = { NODE_ENV: process.env.NODE_ENV, SCHEMA_DRIFT_ACTION: process.env.SCHEMA_DRIFT_ACTION };

  try {
    await client.query(`CREATE SCHEMA ${scratch}`);
    await client.query(`SET search_path TO ${scratch}`);

    const tableNames = expectedTables().map(t => getTableConfig(t).name).sort();

    /* ------------------------------------------------------ empty database --- */

    console.log('empty database');

    const empty = await findSchemaDrift(client);
    check('every table is reported missing', [...empty.missingTables].sort(), tableNames);

    const created = await ensureSchema(client);
    check('nothing is missing afterwards', created.drift, { missingTables: [], missingColumns: [] });
    check('one statement per table', created.applied.length, tableNames.length);

    const again = await ensureSchema(client);
    check('a second run changes nothing', again.applied, []);

    /* ------------------------------------- the production fault: external_id --- */

    console.log('production fault: bookings without external_id');

    await client.query('ALTER TABLE bookings DROP COLUMN external_id');

    check(
      'the query behind Contacts/Bookings/Analytics fails as it did in production',
      await errorOf(() => client.query('SELECT id, external_id FROM bookings')),
      'column "external_id" does not exist'
    );

    const drift = await findSchemaDrift(client);
    check('drift names exactly that column', drift, {
      missingTables: [],
      missingColumns: [{ table: 'bookings', column: 'external_id' }],
    });

    const repaired = await ensureSchema(client);
    check('one ALTER repairs it', repaired.applied.length, 1);
    check('the ALTER is additive', /^ALTER TABLE "bookings" ADD COLUMN IF NOT EXISTS "external_id" text/.test(repaired.applied[0]), true);
    check('no drift afterwards', hasDrift(repaired.drift), false);
    check(
      'the same query now succeeds',
      await errorOf(() => client.query('SELECT id, external_id FROM bookings')),
      null
    );

    /* ------------------------------------------------- populated tables --- */

    console.log('populated tables');

    await client.query(
      `INSERT INTO booking_links (user_id, slug, title, duration) VALUES (25, 'intro', 'Intro call', 30)`
    );
    await client.query('ALTER TABLE booking_links DROP COLUMN max_seats');
    await client.query('ALTER TABLE booking_links DROP COLUMN brand_color');
    await ensureSchema(client);
    const { rows } = await client.query(
      'SELECT max_seats, brand_color FROM booking_links WHERE user_id = 25'
    );
    check('existing rows are backfilled with the column default', rows[0], {
      max_seats: 0,
      brand_color: null,
    });

    await client.query('DROP TABLE out_of_office');
    const recreated = await ensureSchema(client);
    check('a missing table is created', recreated.applied.length, 1);
    check('and is usable', await errorOf(() => client.query('SELECT * FROM out_of_office')), null);

    /* ---------------------------------------------- deploy gate (boot) --- */

    console.log('deploy gate');

    // A database the guard is not allowed to alter: reads pass through, DDL is
    // refused. This is "the deploy is ahead of the database and cannot fix it".
    const readOnly = {
      query: (text: string, params?: unknown[]) => {
        if (/^\s*(ALTER|CREATE)/i.test(text)) return Promise.reject(new Error('permission denied'));
        return client.query(text, params as any[]);
      },
    };
    await client.query('ALTER TABLE bookings DROP COLUMN external_id');

    const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
      const saved = [console.log, console.warn, console.error];
      console.log = console.warn = console.error = () => {};
      try { return await run(); } finally { [console.log, console.warn, console.error] = saved; }
    };

    process.env.NODE_ENV = 'production';
    delete process.env.SCHEMA_DRIFT_ACTION;
    const fatal = await quiet(() => errorOf(() => enforceSchema(readOnly)));
    check(
      'production refuses to start when the schema is behind',
      fatal,
      'Database schema is behind the application: missing column bookings.external_id. ' +
      'Refusing to start (set SCHEMA_DRIFT_ACTION=warn to override).'
    );

    process.env.SCHEMA_DRIFT_ACTION = 'warn';
    check('SCHEMA_DRIFT_ACTION=warn downgrades it to a log line',
      await quiet(() => errorOf(() => enforceSchema(readOnly))), null);

    process.env.NODE_ENV = 'development';
    delete process.env.SCHEMA_DRIFT_ACTION;
    check('development does not block on drift',
      await quiet(() => errorOf(() => enforceSchema(readOnly))), null);

    process.env.NODE_ENV = 'production';
    check('production starts once the guard can repair the database',
      await quiet(() => errorOf(() => enforceSchema(client))), null);
  } finally {
    process.env.NODE_ENV = savedEnv.NODE_ENV;
    if (savedEnv.SCHEMA_DRIFT_ACTION === undefined) delete process.env.SCHEMA_DRIFT_ACTION;
    else process.env.SCHEMA_DRIFT_ACTION = savedEnv.SCHEMA_DRIFT_ACTION;
    await client.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`).catch(() => {});
    await client.end();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
