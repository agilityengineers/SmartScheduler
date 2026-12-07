/**
 * Checks that a user has one timezone, whichever screen asks.
 *
 * The production fault: /api/users/current said "UTC" for an account whose
 * Availability page said Eastern. The account row (users.timezone) and the
 * settings row (settings.preferred_timezone) are separate columns and nothing
 * kept them in step.
 *
 * The first half runs against in-memory storage. The second half checks the
 * boot-time repair of rows that had already drifted, and needs Postgres; it
 * runs when DATABASE_URL is set, inside a throwaway schema that is dropped at
 * the end, and is skipped otherwise.
 *
 * Run with:  npx tsx server/tests/userTimeZoneTest.ts
 *            DATABASE_URL=postgres://... npx tsx server/tests/userTimeZoneTest.ts
 */
import pkg from 'pg';
import { storage } from '../storage';
import { ensureSchema } from '../schemaGuard';
import {
  getUserTimeZone, isValidTimeZone, reconcileUserTimeZones, resolveUserTimeZone, setUserTimeZone,
} from '../utils/userTimeZone';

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
  // The first half writes through `storage`, which must be the in-memory store.
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('userTimeZoneTest writes through the storage layer; run it without USE_POSTGRES=true / NODE_ENV=production.');
    process.exitCode = 2;
    return;
  }

  /* ------------------------------------------------------- resolving --- */

  console.log('which value is the user\'s timezone');

  check('the reported account: UTC on the account, Eastern in Settings',
    resolveUserTimeZone({ timezone: 'UTC' }, { preferredTimezone: 'America/New_York' }), 'America/New_York');
  check('Settings wins when both are set (what booking pages already did)',
    resolveUserTimeZone({ timezone: 'America/Chicago' }, { preferredTimezone: 'America/Denver' }), 'America/Denver');
  check('a deliberate UTC in Settings is respected',
    resolveUserTimeZone({ timezone: 'America/New_York' }, { preferredTimezone: 'UTC' }), 'UTC');
  check('no settings row: the account value',
    resolveUserTimeZone({ timezone: 'Europe/London' }, null), 'Europe/London');
  check('nothing usable: UTC',
    resolveUserTimeZone({ timezone: null }, { preferredTimezone: '' }), 'UTC');
  check('a corrupt Settings value falls back to the account',
    resolveUserTimeZone({ timezone: 'Europe/London' }, { preferredTimezone: 'Mars/Olympus' }), 'Europe/London');

  check('IANA names are accepted', [isValidTimeZone('America/New_York'), isValidTimeZone('UTC')], [true, true]);
  check('anything else is not', [isValidTimeZone('Eastern'), isValidTimeZone(''), isValidTimeZone(null)], [false, false, false]);

  /* --------------------------------------------------------- writing --- */

  console.log('one write updates both places');

  const stamp = Date.now();
  const user = await storage.createUser({
    username: `tz${stamp}`, password: 'x', email: `tz${stamp}@example.com`, timezone: 'UTC',
  } as any);

  check('before any settings exist, the account value is used', await getUserTimeZone(user.id), 'UTC');

  await setUserTimeZone(user.id, 'America/Chicago');
  check('setting it with no settings row updates the account',
    (await storage.getUser(user.id))?.timezone, 'America/Chicago');

  await storage.createSettings({ userId: user.id, preferredTimezone: 'America/Chicago' } as any);
  await setUserTimeZone(user.id, 'America/New_York');
  check('setting it updates the account and Settings together',
    [(await storage.getUser(user.id))?.timezone, (await storage.getSettings(user.id))?.preferredTimezone],
    ['America/New_York', 'America/New_York']);
  check('and that is what every reader gets', await getUserTimeZone(user.id), 'America/New_York');

  check('an invalid timezone is refused',
    await errorOf(() => setUserTimeZone(user.id, 'Eastern Time')), '"Eastern Time" is not a valid timezone');
  check('and changes nothing',
    [(await storage.getUser(user.id))?.timezone, (await storage.getSettings(user.id))?.preferredTimezone],
    ['America/New_York', 'America/New_York']);

  /* ------------------------------------------ repairing drifted rows --- */

  if (!process.env.DATABASE_URL) {
    console.log('repairing drifted rows\n  skip  needs DATABASE_URL (Postgres)');
  } else {
    console.log('repairing drifted rows (Postgres)');

    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    const scratch = `user_tz_test_${stamp}`;
    const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
      const saved = [console.log, console.warn];
      console.log = console.warn = () => {};
      try { return await run(); } finally { [console.log, console.warn] = saved; }
    };

    try {
      await client.query(`CREATE SCHEMA ${scratch}`);
      await client.query(`SET search_path TO ${scratch}`);
      await quiet(() => ensureSchema(client));

      const insertUser = async (name: string, timezone: string | null) => (await client.query(
        `INSERT INTO users (username, password, email, timezone) VALUES ($1, 'x', $2, $3) RETURNING id`,
        [name, `${name}@example.com`, timezone]
      )).rows[0].id as number;
      const insertSettings = (userId: number, timezone: string | null) => client.query(
        `INSERT INTO settings (user_id, preferred_timezone) VALUES ($1, $2)`, [userId, timezone]
      );

      const drifted = await insertUser('drifted', 'UTC');           // the reported account
      await insertSettings(drifted, 'America/New_York');
      const agreed = await insertUser('agreed', 'America/Chicago');
      await insertSettings(agreed, 'America/Chicago');
      const noSettings = await insertUser('nosettings', 'Europe/London');
      const blank = await insertUser('blank', 'Asia/Tokyo');         // settings row with nothing chosen
      await insertSettings(blank, null);

      check('one account is repaired', await reconcileUserTimeZones(client), 1);

      const { rows } = await client.query('SELECT username, timezone FROM users ORDER BY id');
      check('the drifted account now matches its Settings; the others are untouched', rows, [
        { username: 'drifted', timezone: 'America/New_York' },
        { username: 'agreed', timezone: 'America/Chicago' },
        { username: 'nosettings', timezone: 'Europe/London' },
        { username: 'blank', timezone: 'Asia/Tokyo' },
      ]);
      check('running it again changes nothing', await reconcileUserTimeZones(client), 0);
    } finally {
      await client.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`).catch(() => {});
      await client.end();
    }
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(err => {
  console.error(err);
  process.exit(1);
});
