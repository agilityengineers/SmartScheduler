/**
 * Checks the boot-time repair of calendar_integrations and the poller's claim,
 * against a real PostgreSQL database.
 *
 * It rebuilds the state production was found in - one Google account held by
 * two rows: an old disconnected one that kept is_primary and every synced
 * event, and a newer connected one nothing ever read - and checks that
 * ensureCalendarIntegrationIntegrity() merges them without losing events, that
 * the duplicate cannot come back, and that the poller no longer stamps
 * last_synced for a calendar it failed to read.
 *
 * THIS WRITES TO THE DATABASE. It only runs against a database whose name ends
 * in "test". On an empty database create the schema first:
 *
 *   export DATABASE_URL=postgres://user:pass@localhost:5432/sstest
 *   npx drizzle-kit push --force
 *   USE_POSTGRES=true npx tsx server/tests/calendarIntegrationDbTest.ts
 */
import { google } from 'googleapis';
import { pool } from '../db';
import { storage } from '../storage';
import { initializeDatabase, ensureCalendarIntegrationIntegrity } from '../initDB';
import { calendarSyncService } from '../utils/calendarSyncService';
import { setTokenRefresherForTests } from '../utils/integrationTokens';

let passed = 0;
let failed = 0;

function check(name: string, condition: boolean, detail?: unknown) {
  if (condition) {
    passed++;
    console.log(`  ok    ${name}`);
  } else {
    failed++;
    console.error(`  FAIL  ${name}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ''}`);
  }
}

const one = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows[0];
const all = async (sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows;

async function insertIntegration(fields: Record<string, unknown>): Promise<number> {
  const row = {
    type: 'google', name: 'Calendar', is_connected: false, is_primary: false, ...fields,
  } as Record<string, unknown>;
  const columns = Object.keys(row);
  const { id } = await one(
    `INSERT INTO calendar_integrations (${columns.join(', ')})
     VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    columns.map(c => row[c])
  );
  return id;
}

async function insertEvent(userId: number, integrationId: number, externalId: string, start: Date) {
  await pool.query(
    `INSERT INTO events (user_id, title, start_time, end_time, external_id, calendar_type, calendar_integration_id)
     VALUES ($1, $2, $3, $4, $5, 'google', $6)`,
    [userId, `Event ${externalId}`, start, new Date(start.getTime() + 3600_000), externalId, integrationId]
  );
}

async function main() {
  const dbName = (() => {
    try { return new URL(process.env.DATABASE_URL || '').pathname.replace(/^\//, ''); } catch { return ''; }
  })();
  if (process.env.USE_POSTGRES !== 'true' || !dbName.endsWith('test')) {
    console.error(
      'Refusing to run: set USE_POSTGRES=true and point DATABASE_URL at a scratch database ' +
      'whose name ends in "test". This test inserts and deletes rows.'
    );
    process.exitCode = 2;
    return;
  }

  await initializeDatabase();

  // Put the table back the way an existing production database has it.
  await pool.query(`
    DROP INDEX IF EXISTS idx_integrations_user_type_calendar;
    ALTER TABLE calendar_integrations DROP COLUMN IF EXISTS last_sync_attempt_at;
    DELETE FROM events; DELETE FROM calendar_integrations;
  `);

  const owner = await storage.createUser({
    username: `dbtest-owner-${Date.now()}`, password: 'x', email: `dbtest-owner-${Date.now()}@example.com`,
  } as any);
  const other = await storage.createUser({
    username: `dbtest-other-${Date.now()}`, password: 'x', email: `dbtest-other-${Date.now()}@example.com`,
  } as any);

  const january = new Date('2026-01-20T15:00:00Z');
  const lastSyncedOld = new Date('2026-01-31T12:00:00Z');

  // The pair from the report: old row = disconnected + primary + all the events;
  // new row = connected + no events.
  const oldRow = await insertIntegration({
    user_id: owner.id, calendar_id: 'owner@example.com', is_connected: false, is_primary: true,
    last_synced: lastSyncedOld,
  });
  const liveRow = await insertIntegration({
    user_id: owner.id, calendar_id: 'owner@example.com', is_connected: true, is_primary: false,
    access_token: 'stale', refresh_token: 'refresh', expires_at: new Date('2026-02-01T00:00:00Z'),
    last_synced: new Date(),
  });
  for (let i = 0; i < 5; i++) {
    await insertEvent(owner.id, oldRow, `old-${i}`, new Date(january.getTime() + i * 86_400_000));
  }
  // One event both rows managed to import.
  await insertEvent(owner.id, oldRow, 'shared', january);
  await insertEvent(owner.id, liveRow, 'shared', january);
  await storage.updateSettings(owner.id, { defaultCalendar: 'google', defaultCalendarIntegrationId: oldRow });

  // Things that must be left alone.
  const zoomRow = await insertIntegration({
    user_id: owner.id, type: 'zoom', calendar_id: 'zoom-user', is_connected: true, is_primary: true,
    access_token: 'z', refresh_token: 'zr',
  });
  const legacyA = await insertIntegration({ user_id: other.id, calendar_id: 'primary', is_connected: true, access_token: 'a', refresh_token: 'ra' });
  const legacyB = await insertIntegration({ user_id: other.id, calendar_id: 'primary', is_connected: true, access_token: 'b', refresh_token: 'rb' });
  const sameCalendarOtherUser = await insertIntegration({
    user_id: other.id, calendar_id: 'owner@example.com', is_connected: true, access_token: 'c', refresh_token: 'rc',
  });
  const cutOff = await insertIntegration({
    user_id: other.id, type: 'outlook', calendar_id: 'AAMk-outlook', is_connected: false, refresh_token: 'still-held',
  });
  const userDisconnected = await insertIntegration({
    user_id: other.id, type: 'outlook', calendar_id: 'AAMk-other', is_connected: false,
  });

  console.log('\nBoot repair');
  await ensureCalendarIntegrationIntegrity();

  const survivors = await all(
    `SELECT id, is_connected, is_primary FROM calendar_integrations WHERE user_id = $1 AND type = 'google'`, [owner.id]
  );
  check('the duplicate pair is merged into one row', survivors.length === 1, survivors);
  check('the connected row is the one kept', survivors[0]?.id === liveRow);
  check('the kept row is connected and primary', survivors[0]?.is_connected === true && survivors[0]?.is_primary === true, survivors[0]);
  check('the old row is gone', !(await one(`SELECT id FROM calendar_integrations WHERE id = $1`, [oldRow])));

  const events = await all(`SELECT external_id, calendar_integration_id FROM events WHERE user_id = $1`, [owner.id]);
  check('no event was lost and the shared one is not doubled',
    events.length === 6 && events.every(e => e.calendar_integration_id === liveRow), events.length);
  check('the default-calendar setting follows the kept row',
    (await storage.getSettings(owner.id))?.defaultCalendarIntegrationId === liveRow);

  check('an unrelated Zoom row is untouched',
    (await one(`SELECT is_primary, is_connected FROM calendar_integrations WHERE id = $1`, [zoomRow]))?.is_primary === true);
  check("rows that only know 'primary' are not merged (they may be different accounts)",
    (await all(`SELECT id FROM calendar_integrations WHERE id = ANY($1)`, [[legacyA, legacyB]])).length === 2);
  check('the same calendar under another user is a separate row',
    !!(await one(`SELECT id FROM calendar_integrations WHERE id = $1`, [sameCalendarOtherUser])));
  check('exactly one primary per user and type',
    (await all(`SELECT user_id, type FROM calendar_integrations WHERE is_connected GROUP BY user_id, type
                HAVING count(*) FILTER (WHERE is_primary) <> 1`)).length === 0);

  check('a row the provider cut off is labelled reconnect_required',
    (await one(`SELECT status FROM calendar_integrations WHERE id = $1`, [cutOff]))?.status === 'reconnect_required');
  check('a row the user disconnected is labelled disconnected',
    (await one(`SELECT status FROM calendar_integrations WHERE id = $1`, [userDisconnected]))?.status === 'disconnected');

  let duplicateRejected = false;
  try {
    await insertIntegration({ user_id: owner.id, calendar_id: 'owner@example.com', is_connected: true });
  } catch (err: any) {
    duplicateRejected = err?.code === '23505';
  }
  check('a second row for the same account is now rejected', duplicateRejected);

  const snapshot = JSON.stringify(await all(`SELECT * FROM calendar_integrations ORDER BY id`));
  await ensureCalendarIntegrationIntegrity();
  check('running the repair again changes nothing',
    JSON.stringify(await all(`SELECT * FROM calendar_integrations ORDER BY id`)) === snapshot);

  console.log('\nPoller claim');
  // Keep the other fixtures out of the batch.
  await pool.query(`UPDATE calendar_integrations SET last_sync_attempt_at = now() WHERE id <> $1`, [liveRow]);
  const syncedBefore = (await one(`SELECT last_synced FROM calendar_integrations WHERE id = $1`, [liveRow])).last_synced;

  // First tick: Google is down.
  let restore = setTokenRefresherForTests('google', async () => { throw Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
  await (calendarSyncService as any).syncStaleIntegrations();
  let row = await one(`SELECT last_synced, last_sync_attempt_at, status, is_connected FROM calendar_integrations WHERE id = $1`, [liveRow]);
  check('the attempt is recorded', !!row.last_sync_attempt_at);
  check('last_synced is NOT stamped for a failed sync', new Date(row.last_synced).getTime() === new Date(syncedBefore).getTime(), row);
  check('the failure is visible on the row', row.status === 'error' && row.is_connected === true, row);
  restore();

  // Within the staleness window the failing row is not hammered.
  let refreshCalls = 0;
  restore = setTokenRefresherForTests('google', async () => {
    refreshCalls++;
    return { access_token: 'fresh', expiry_date: Date.now() + 3600_000 };
  });
  await (calendarSyncService as any).syncStaleIntegrations();
  check('a row just attempted is not retried on the next tick', refreshCalls === 0);

  // Once stale again, with Google back, it syncs for real.
  (google as any).calendar = () => ({
    events: {
      list: async () => ({
        data: { items: [{
          id: 'live-1', summary: 'Live',
          start: { dateTime: new Date(Date.now() + 86_400_000).toISOString() },
          end: { dateTime: new Date(Date.now() + 90_000_000).toISOString() },
        }] },
      }),
    },
  });
  await pool.query(`UPDATE calendar_integrations SET last_sync_attempt_at = now() - interval '1 hour' WHERE id = $1`, [liveRow]);
  await (calendarSyncService as any).syncStaleIntegrations();
  row = await one(`SELECT last_synced, expires_at, status, error FROM calendar_integrations WHERE id = $1`, [liveRow]);
  check('the token refresh is saved with its new expiry', refreshCalls === 1 && new Date(row.expires_at).getTime() > Date.now(), row.expires_at);
  check('last_synced moves once the calendar is actually read', new Date(row.last_synced).getTime() > new Date(syncedBefore).getTime());
  check('status returns to active', row.status === 'active' && row.error === null, row);
  check('the event is imported',
    !!(await one(`SELECT id FROM events WHERE external_id = 'live-1' AND calendar_integration_id = $1`, [liveRow])));
  restore();

  // Clean up everything this run created.
  await pool.query(`DELETE FROM events WHERE user_id = ANY($1)`, [[owner.id, other.id]]);
  await pool.query(`DELETE FROM calendar_integrations WHERE user_id = ANY($1)`, [[owner.id, other.id]]);
  await pool.query(`DELETE FROM settings WHERE user_id = ANY($1)`, [[owner.id, other.id]]);
  await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [[owner.id, other.id]]);

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
}).finally(async () => {
  await pool.end().catch(() => {});
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
});
