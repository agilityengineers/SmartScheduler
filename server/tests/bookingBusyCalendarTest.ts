/**
 * End-to-end: book through the public booking API against a host whose Google
 * Calendar has known busy blocks.
 *
 * This is the request from the production report -
 *   GET /api/public/{user}/booking/{slug}/availability?startDate=..&endDate=..&timezone=America/New_York
 * - followed by the POST the booking page makes, served by the real router
 * over HTTP and backed by Postgres. Google is replaced by a stand-in calendar
 * holding the same three busy blocks as the report (9:00-9:30, 10:00-11:00 and
 * 15:00-16:00 Eastern).
 *
 * Run with:
 *   USE_POSTGRES=true DATABASE_URL=postgres://.../some_test_db \
 *     npx tsx server/tests/bookingBusyCalendarTest.ts
 *
 * It creates its own rows and removes them afterwards. It only adds tables or
 * columns the application itself would add on boot. It refuses to run unless
 * the database name contains "test".
 */
import express from 'express';
import type { AddressInfo } from 'net';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

const TZ = 'America/New_York';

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

function nextMonday(): string {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while (formatInTimeZone(d, TZ, 'i') !== '1') d.setUTCDate(d.getUTCDate() + 1);
  return formatInTimeZone(d, TZ, 'yyyy-MM-dd');
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL || '';
  if (process.env.USE_POSTGRES !== 'true' || !url) {
    console.error('bookingBusyCalendarTest needs USE_POSTGRES=true and DATABASE_URL.');
    process.exitCode = 2;
    return;
  }
  if (!/test/i.test(new URL(url).pathname)) {
    console.error('Refusing to run: the database name must contain "test".');
    process.exitCode = 2;
    return;
  }

  // Imported here so the guards above run before anything connects.
  const realLog = console.log;
  console.log = () => {};
  const { pool } = await import('../db');
  const { initializeDatabase } = await import('../initDB');
  const { storage } = await import('../storage');
  const { googleApi } = await import('../calendarServices/googleCalendar');
  const { emailService } = await import('../utils/emailService');
  const { getUniqueUserPath } = await import('../utils/pathUtils');
  const { default: bookingPathsRoutes } = await import('../routes/bookingPaths');

  await initializeDatabase();

  // The public booking route is rate limited per client, with the count kept
  // in this database. Clear this client's count so repeated runs against the
  // same test database do not start out throttled.
  const clearBookingThrottle = () =>
    pool.query(`DELETE FROM rate_limit_hits WHERE key LIKE 'public-booking%'`).catch(() => {});
  await clearBookingThrottle();

  const DAY = nextMonday();
  const at = (hhmm: string) => fromZonedTime(`${DAY}T${hhmm}:00`, TZ);
  const stamp = Date.now();

  /* ------------------------------------------------------- fake Google --- */

  const calendar: any[] = [
    { id: 'standup', status: 'confirmed', start: { dateTime: at('09:00').toISOString() }, end: { dateTime: at('09:30').toISOString() } },
    { id: 'client-call', status: 'confirmed', start: { dateTime: at('10:00').toISOString() }, end: { dateTime: at('11:00').toISOString() } },
    { id: 'review', status: 'confirmed', start: { dateTime: at('15:00').toISOString() }, end: { dateTime: at('16:00').toISOString() } },
  ];
  const written: any[] = [];

  googleApi.calendarFor = () => ({
    events: {
      list: async ({ timeMin, timeMax }: any) => ({
        data: {
          timeZone: TZ,
          items: calendar.filter(item =>
            new Date(item.start.dateTime) < new Date(timeMax) && new Date(item.end.dateTime) > new Date(timeMin)),
        },
      }),
      insert: async ({ requestBody }: any) => {
        const item = { id: `created-${written.length + 1}`, status: 'confirmed', ...requestBody };
        calendar.push(item);
        written.push(item);
        return { data: item };
      },
    },
  });
  (emailService as any).sendEmail = async () => ({ success: true });

  /* ------------------------------------------------------------- fixtures --- */

  const host = await storage.createUser({
    username: `busyhost${stamp}`, password: 'x', email: `busyhost${stamp}@example.com`,
    firstName: 'Busy', lastName: `Host${stamp}`, timezone: TZ,
  } as any);
  const integration = await storage.createCalendarIntegration({
    userId: host.id, type: 'google', name: 'Work', calendarId: 'primary',
    accessToken: 'access-token', refreshToken: 'refresh-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000), isConnected: true, isPrimary: true,
  } as any);
  const link = await storage.createBookingLink({
    userId: host.id, slug: `busy-calendar-${stamp}`, title: 'Busy calendar test', duration: 60,
    leadTime: 0, bufferBefore: 0, bufferAfter: 0, startTimeIncrement: 30, meetingType: 'in-person',
    location: 'Office',
  } as any);
  const userPath = await getUniqueUserPath(host);

  const app = express();
  app.use(express.json());
  app.use('/api/public', bookingPathsRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/public/${userPath}/booking/${link.slug}`;

  const slots = async (): Promise<string[]> => {
    const query = new URLSearchParams({
      startDate: at('00:00').toISOString(),
      endDate: new Date(at('00:00').getTime() + 24 * 60 * 60 * 1000 - 1).toISOString(),
      timezone: TZ,
    });
    const res = await fetch(`${base}/availability?${query}`);
    const body = await res.json() as { start: string }[];
    return body.map(s => formatInTimeZone(new Date(s.start), TZ, 'HH:mm'));
  };

  const book = async (start: string, end: string, email = `guest${stamp}@example.com`) => {
    const res = await fetch(base, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Test Guest', email, timezone: TZ,
        startTime: at(start).toISOString(), endTime: at(end).toISOString(),
      }),
    });
    const body = await res.json() as any;
    return { status: res.status, message: body?.message as string | undefined };
  };

  try {
    console.log = realLog;
    console.log(`public booking API, ${DAY}, host busy 9:00-9:30, 10:00-11:00, 15:00-16:00 Eastern`);
    console.log = () => {};

    const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
      const saved = [console.warn, console.error];
      console.warn = console.error = () => {};
      try { return await run(); } finally { [console.warn, console.error] = saved; }
    };
    const say = (name: string, actual: unknown, expected: unknown) => {
      console.log = realLog;
      check(name, actual, expected);
      console.log = () => {};
    };

    const offered = await quiet(slots);
    say('availability omits 9:00, 9:30, 10:00, 10:30, 2:30, 3:00 and 3:30', offered,
      ['11:00', '11:30', '12:00', '12:30', '13:00', '13:30', '14:00', '16:00']);

    const conflict = 'This time slot conflicts with an existing event (including buffer time)';
    say('booking 9:00 is refused', await quiet(() => book('09:00', '10:00')), { status: 400, message: conflict });
    say('booking 10:30 is refused', await quiet(() => book('10:30', '11:30')), { status: 400, message: conflict });
    say('booking 2:30 is refused', await quiet(() => book('14:30', '15:30')), { status: 400, message: conflict });
    say('nothing was written for the refused bookings', (await storage.getBookings(link.id)).length, 0);

    const accepted = await quiet(() => book('11:00', '12:00'));
    say('booking 11:00 is accepted', accepted.status, 201);

    const stored = await storage.getBookings(link.id);
    say('the booking is stored', stored.map(b => formatInTimeZone(new Date(b.startTime), TZ, 'HH:mm')), ['11:00']);
    say('and written to the host\'s Google Calendar',
      written.map(e => formatInTimeZone(new Date(e.start.dateTime), TZ, 'HH:mm')), ['11:00']);

    say('the booked slot is no longer offered', (await quiet(slots)).includes('11:00'), false);
    say('a second guest cannot take it',
      await quiet(() => book('11:00', '12:00', `other${stamp}@example.com`)), { status: 400, message: conflict });
  } finally {
    console.log = () => {};
    server.close();
    // Remove what this run created.
    await pool.query('DELETE FROM bookings WHERE booking_link_id = $1', [link.id]).catch(() => {});
    await pool.query('DELETE FROM events WHERE user_id = $1', [host.id]).catch(() => {});
    await pool.query('DELETE FROM booking_links WHERE id = $1', [link.id]).catch(() => {});
    await pool.query('DELETE FROM calendar_integrations WHERE id = $1', [integration.id]).catch(() => {});
    await pool.query('DELETE FROM settings WHERE user_id = $1', [host.id]).catch(() => {});
    await pool.query('DELETE FROM users WHERE id = $1', [host.id]).catch(() => {});
    await clearBookingThrottle();
    await pool.end().catch(() => {});
    console.log = realLog;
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
