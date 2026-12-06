/**
 * Availability must respect the host's connected calendar.
 *
 * Reproduces the production report: for a 60-minute link, 9:00-17:00 Eastern,
 * the booking page offered all 15 slots on a day when the host's Google
 * Calendar was busy 9:00-9:30, 10:00-11:00 and 15:00-16:00. Seven of those
 * slots would have double-booked.
 *
 * Also pins the reasons it could happen without anyone noticing:
 *   - availability trusted a local mirror of the calendar, which had not been
 *     refreshed for months;
 *   - a sync failure was swallowed, so the integration still read "Connected";
 *   - sync decided whether a calendar was usable by looking at the user's
 *     PRIMARY Google row, so a stale duplicate row could block a healthy one.
 *
 * Run with:  npx tsx server/tests/calendarAvailabilityTest.ts
 *
 * Self-contained: in-memory store, and a stand-in for Google's API with known
 * busy blocks. No database, no network.
 */
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { storage } from '../storage';
import { googleApi } from '../calendarServices/googleCalendar';
import { teamSchedulingService } from '../utils/teamSchedulingService';
import { getBusyForUsers, overlapsBusy } from '../utils/calendarBusyService';
import { calendarSyncService } from '../utils/calendarSyncService';
import { emailService } from '../utils/emailService';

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

/** The next Monday at least two days away, as yyyy-MM-dd in Eastern time. */
function nextMonday(): string {
  const d = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  while (formatInTimeZone(d, TZ, 'i') !== '1') d.setUTCDate(d.getUTCDate() + 1);
  return formatInTimeZone(d, TZ, 'yyyy-MM-dd');
}

const DAY = nextMonday();
const at = (hhmm: string, day = DAY) => fromZonedTime(`${day}T${hhmm}:00`, TZ);
const dayStart = at('00:00');
const dayEnd = new Date(at('00:00').getTime() + 24 * 60 * 60 * 1000 - 1);

/* --------------------------------------------------------- fake Google --- */

interface FakeItem { [key: string]: any }

// What "Google" holds, keyed by calendar id, and how it should answer.
const google = {
  calendars: new Map<string, FakeItem[]>(),
  fail: null as null | (() => never),
  listCalls: 0,
};

googleApi.calendarFor = () => ({
  events: {
    list: async ({ calendarId, timeMin, timeMax }: any) => {
      google.listCalls++;
      if (google.fail) google.fail();
      const min = new Date(timeMin).getTime();
      const max = new Date(timeMax).getTime();
      const items = (google.calendars.get(calendarId) || []).filter(item => {
        const start = new Date(item.start.dateTime || `${item.start.date}T05:00:00Z`).getTime();
        const end = new Date(item.end.dateTime || `${item.end.date}T05:00:00Z`).getTime();
        return start < max && end > min;
      });
      return { data: { items, timeZone: TZ } };
    },
  },
});
googleApi.refreshAccessToken = async () => {
  throw Object.assign(new Error('invalid_grant'), {
    response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
  });
};

// Owner alerts, captured instead of sent.
const alerts: string[] = [];
(emailService as any).sendEmail = async (message: { to: string; subject: string }) => {
  alerts.push(`${message.to}: ${message.subject}`);
  return { success: true };
};

const timed = (id: string, start: string, end: string, extra: FakeItem = {}): FakeItem => ({
  id, summary: id, status: 'confirmed',
  start: { dateTime: at(start).toISOString() },
  end: { dateTime: at(end).toISOString() },
  ...extra,
});

const slotTimes = (slots: { start: Date }[]) => slots.map(s => formatInTimeZone(s.start, TZ, 'HH:mm'));

const ALL_SLOTS = [
  '09:00', '09:30', '10:00', '10:30', '11:00', '11:30', '12:00', '12:30',
  '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00',
];
// What the production report said must go, and what must therefore remain.
const DOUBLE_BOOKING_SLOTS = ['09:00', '09:30', '10:00', '10:30', '14:30', '15:00', '15:30'];
const SAFE_SLOTS = ALL_SLOTS.filter(s => !DOUBLE_BOOKING_SLOTS.includes(s));

async function quietly<T>(run: () => Promise<T>): Promise<T> {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await run(); } finally { [console.log, console.warn, console.error] = saved; }
}

const availability = (userId: number, bufferBefore = 0, bufferAfter = 0) =>
  quietly(() => teamSchedulingService.findCommonAvailability(
    [userId], dayStart, dayEnd, 60, bufferBefore, bufferAfter, TZ, 30
  ));

async function connectGoogle(userId: number, calendarId: string, extra: Record<string, unknown> = {}) {
  return storage.createCalendarIntegration({
    userId, type: 'google', name: calendarId, calendarId,
    accessToken: 'access-token', refreshToken: 'refresh-token',
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    isConnected: true, isPrimary: true,
    ...extra,
  } as any);
}

async function main(): Promise<void> {
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('This test runs against the in-memory store; unset USE_POSTGRES / NODE_ENV.');
    process.exitCode = 2;
    return;
  }

  /* ------------------------------------- the production case, read live --- */

  console.log(`busy Google calendar on ${DAY} (9:00-9:30, 10:00-11:00, 15:00-16:00 Eastern)`);

  const host = await storage.createUser({
    username: 'busy-host', password: 'x', email: 'busy-host@example.com', timezone: TZ,
  });
  const hostCal = await connectGoogle(host.id, 'host@example.com');

  google.calendars.set('host@example.com', [
    timed('standup', '09:00', '09:30'),
    timed('client-call', '10:00', '11:00'),
    timed('review', '15:00', '16:00'),
    // None of these make the host busy, and Google's own free/busy agrees:
    timed('focus-time-marked-free', '12:00', '13:00', { transparency: 'transparent' }),
    timed('declined-invite', '13:00', '14:00', {
      attendees: [{ self: true, responseStatus: 'declined' }],
    }),
    timed('cancelled', '11:00', '12:00', { status: 'cancelled' }),
  ]);

  const offered = slotTimes(await availability(host.id));
  check('the seven double-booking slots are not offered', offered.filter(s => DOUBLE_BOOKING_SLOTS.includes(s)), []);
  check('every other slot still is', offered, SAFE_SLOTS);
  check('a meeting ending at 11:00 leaves the 11:00 slot bookable', offered.includes('11:00'), true);

  /* ----------------------------------------------------------- buffers --- */

  console.log('buffers');

  check(
    '15 minutes before: 11:00 now runs into the 10:00-11:00 call',
    slotTimes(await availability(host.id, 15, 0)).includes('11:00'),
    false
  );
  check(
    '15 minutes after: 14:00-15:00 now runs into the 15:00 review',
    slotTimes(await availability(host.id, 0, 15)).includes('14:00'),
    false
  );

  /* ---------------------------------------- the mirror is not the source --- */

  console.log('stale local mirror');

  // A copy of an event that was deleted in Google long ago, still sitting in
  // the local table. With the calendar answering live it must not block.
  const phantom = await storage.createEvent({
    userId: host.id, title: 'Deleted upstream', startTime: at('13:00'), endTime: at('14:00'),
    calendarType: 'google', calendarIntegrationId: hostCal.id, externalId: 'phantom',
  } as any);
  check('a phantom mirrored event does not block a free slot', slotTimes(await availability(host.id)), SAFE_SLOTS);

  // An event created in SmartScheduler with no external calendar behind it
  // always counts.
  const local = await storage.createEvent({
    userId: host.id, title: 'Local hold', startTime: at('16:00'), endTime: at('17:00'),
  } as any);
  check('a locally created event still blocks', slotTimes(await availability(host.id)).includes('16:00'), false);
  await storage.deleteEvent(local.id);

  /* --------------------------------------- beyond the mirror's 90 days --- */

  console.log('beyond the sync window');

  const far = formatInTimeZone(new Date(at('00:00').getTime() + 126 * 24 * 60 * 60 * 1000), TZ, 'yyyy-MM-dd');
  google.calendars.get('host@example.com')!.push({
    id: 'far-future', status: 'confirmed',
    start: { dateTime: at('09:00', far).toISOString() },
    end: { dateTime: at('17:00', far).toISOString() },
  });
  const farSlots = await quietly(() => teamSchedulingService.findCommonAvailability(
    [host.id], at('00:00', far), new Date(at('00:00', far).getTime() + 24 * 60 * 60 * 1000 - 1), 60, 0, 0, TZ, 30
  ));
  check('a day 18 weeks out is checked against Google too', slotTimes(farSlots), []);

  /* ------------------------------------------------- all-day and overlap --- */

  console.log('events that cross the edges of the window');

  const offsite = await storage.createEvent({
    userId: host.id, title: 'Two-day offsite',
    startTime: new Date(dayStart.getTime() - 6 * 60 * 60 * 1000),
    endTime: new Date(dayEnd.getTime() + 6 * 60 * 60 * 1000),
  } as any);
  check('an event that starts before the day and ends after it blocks the day', slotTimes(await availability(host.id)), []);
  await storage.deleteEvent(offsite.id);

  /* ------------------------------------------ booking-time conflict check --- */

  console.log('booking-time conflict check');

  const wouldConflict = async (start: string, end: string) => {
    const busy = await quietly(() => getBusyForUsers([host.id], at(start), at(end)));
    return overlapsBusy(busy.events, at(start), at(end));
  };
  check('booking 9:00-10:00 is refused', await wouldConflict('09:00', '10:00'), true);
  check('booking 10:30-11:30 is refused', await wouldConflict('10:30', '11:30'), true);
  check('booking 14:30-15:30 is refused', await wouldConflict('14:30', '15:30'), true);
  check('booking 11:00-12:00 is accepted', await wouldConflict('11:00', '12:00'), false);
  check('booking 14:00-15:00 is accepted', await wouldConflict('14:00', '15:00'), false);

  /* ------------------------------------------ transient provider failure --- */

  console.log('Google unreachable');

  google.fail = () => { throw Object.assign(new Error('backendError'), { response: { status: 503, data: { error: { message: 'Backend Error' } } } }); };

  const during = slotTimes(await availability(host.id));
  check('falls back to the mirror (the phantom now blocks again)', during.includes('13:00'), false);

  let afterBlip = await storage.getCalendarIntegration(hostCal.id);
  check('the failure is recorded on the integration', {
    status: afterBlip?.status, error: afterBlip?.error, failures: afterBlip?.syncFailureCount, connected: afterBlip?.isConnected,
  }, {
    status: 'error',
    error: 'Could not read busy times from Google Calendar: Backend Error (HTTP 503)',
    failures: 1,
    connected: true,
  });

  const lookup = await quietly(() => getBusyForUsers([host.id], dayStart, dayEnd));
  check('and reported to the caller as unverified', lookup.unverified.map(u => u.integrationId), [hostCal.id]);

  process.env.AVAILABILITY_REQUIRE_CALENDAR = 'true';
  check('with AVAILABILITY_REQUIRE_CALENDAR, no slots are offered blind', slotTimes(await availability(host.id)), []);
  delete process.env.AVAILABILITY_REQUIRE_CALENDAR;

  check('a burst of failed page loads counts once and alerts nobody',
    { failures: (await storage.getCalendarIntegration(hostCal.id))?.syncFailureCount, alerts },
    { failures: 1, alerts: [] });

  // Still failing five and ten minutes later.
  calendarSyncService.failureCountIntervalMs = 0;
  await availability(host.id);
  check('no alert on the second failure', alerts, []);
  await availability(host.id);
  check('the owner is emailed on the third failure in a row', alerts,
    ['busy-host@example.com: Your Google calendar is not syncing']);
  await availability(host.id);
  check('and only once per streak', alerts.length, 1);
  calendarSyncService.failureCountIntervalMs = 5 * 60 * 1000;
  alerts.length = 0;

  google.fail = null;
  await availability(host.id);
  afterBlip = await storage.getCalendarIntegration(hostCal.id);
  check('recovery clears the error', {
    status: afterBlip?.status, error: afterBlip?.error, failures: afterBlip?.syncFailureCount,
  }, { status: 'ok', error: null, failures: 0 });
  await storage.deleteEvent(phantom.id);

  /* ------------------------------------------------------ revoked grant --- */

  console.log('revoked or expired Google grant');

  const revoked = await storage.createUser({
    username: 'revoked-host', password: 'x', email: 'revoked-host@example.com', timezone: TZ,
  });
  // Access token expired; the refresh is answered with invalid_grant.
  const deadCal = await connectGoogle(revoked.id, 'revoked@example.com', {
    expiresAt: new Date(Date.now() - 60 * 1000),
    lastSynced: new Date('2025-11-07T12:00:00Z'),
  });

  const result = await quietly(() => calendarSyncService.syncIntegrationDetailed(revoked.id, deadCal.id, 'google'));
  check('sync reports that a reconnect is needed', { ok: result.ok, status: result.status }, { ok: false, status: 'reauth_required' });

  const dead = await storage.getCalendarIntegration(deadCal.id);
  check('the integration no longer reads as connected', dead?.isConnected, false);
  check('it carries the reason', dead?.status + ': ' + dead?.error,
    'reauth_required: Google no longer accepts this connection (Token has been expired or revoked. (HTTP 400)). Reconnect the calendar.');
  check('"last synced" still shows the last sync that worked', dead?.lastSynced?.toISOString(), '2025-11-07T12:00:00.000Z');
  check('the owner is emailed straight away', alerts,
    ['revoked-host@example.com: Action needed: your Google calendar was disconnected']);

  const deadLookup = await quietly(() => getBusyForUsers([revoked.id], dayStart, dayEnd));
  check('availability reports that calendar as unverified', deadLookup.unverified.map(u => u.integrationId), [deadCal.id]);

  /* --------------------------------- a stale duplicate row must not win --- */

  console.log('stale duplicate integration row');

  const twice = await storage.createUser({
    username: 'reconnected-host', password: 'x', email: 'reconnected-host@example.com', timezone: TZ,
  });
  // Left over from an earlier connection: primary, but dead.
  await connectGoogle(twice.id, 'old@example.com', { isConnected: false, isPrimary: true, accessToken: null });
  // The one actually in use.
  const liveCal = await connectGoogle(twice.id, 'current@example.com', { isPrimary: false });
  google.calendars.set('current@example.com', [timed('weekly-sync', '09:00', '10:00')]);

  const synced = await quietly(() => calendarSyncService.syncIntegrationDetailed(twice.id, liveCal.id, 'google'));
  check('the connected calendar syncs although the primary row is dead', synced.ok, true);

  const mirrored = await storage.getEvents(twice.id, dayStart, dayEnd);
  check('its events reach the Meetings list', mirrored.map(e => e.title), ['weekly-sync']);
  check('"last synced" is set by the successful sync', !!(await storage.getCalendarIntegration(liveCal.id))?.lastSynced, true);
  check('and its busy time is honoured', slotTimes(await availability(twice.id)).slice(0, 2), ['10:00', '10:30']);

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
