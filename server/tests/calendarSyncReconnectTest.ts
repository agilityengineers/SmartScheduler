/**
 * Checks on calendar token refresh, sync bookkeeping and OAuth state.
 *
 * These pin the defects behind "Google is connected but has imported nothing
 * since February":
 *
 *   1. Sync authenticated the user's PRIMARY integration rather than the one it
 *      was asked to sync. With an old disconnected primary next to a new
 *      connected row, the connected row was never read and never refreshed.
 *   2. The poller stamped last_synced before trying, so the row looked freshly
 *      synced while importing nothing.
 *   3. A dead refresh token produced no status, no error and no "Reconnect".
 *   4. The OAuth `state` was a constant: no nonce, no tie to the user.
 *
 * Run with:  npx tsx server/tests/calendarSyncReconnectTest.ts
 *
 * Self-contained: the in-memory store, a stubbed Google API client and stubbed
 * token refreshers. No network, no live server.
 */
import { google } from 'googleapis';
import { storage } from '../storage';
import { GoogleCalendarService } from '../calendarServices/googleCalendar';
import { ZoomService } from '../calendarServices/zoomService';
import { calendarSyncService } from '../utils/calendarSyncService';
import { teamSchedulingService } from '../utils/teamSchedulingService';
import { resolveCalendarTarget } from '../utils/bookingCalendarService';
import {
  IntegrationStatus,
  ReconnectRequiredError,
  ensureFreshAccessToken,
  ensurePrimaryIsConnected,
  setTokenRefresherForTests,
} from '../utils/integrationTokens';
import { createOAuthState, consumeOAuthState, OAUTH_STATE_TTL_MS } from '../utils/oauthState';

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

// ---- fixtures ---------------------------------------------------------------

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const LONG_AGO = new Date(Date.now() - 300 * DAY);

let seq = 0;
async function makeUser() {
  seq++;
  return storage.createUser({
    username: `sync-test-${seq}`,
    password: 'x',
    email: `sync-test-${seq}@example.com`,
    role: 'USER',
    timezone: 'UTC',
  } as any);
}

async function makeIntegration(userId: number, overrides: Record<string, any> = {}) {
  const { status, error, settings, ...insert } = overrides;
  const row = await storage.createCalendarIntegration({
    userId,
    type: 'google',
    name: 'Calendar',
    accessToken: 'stale-access-token',
    refreshToken: 'refresh-token',
    expiresAt: LONG_AGO,
    calendarId: 'owner@example.com',
    lastSynced: LONG_AGO,
    isConnected: true,
    isPrimary: false,
    ...insert,
  } as any);
  if (status !== undefined || error !== undefined || settings !== undefined) {
    return (await storage.updateCalendarIntegration(row.id, { status, error, settings }))!;
  }
  return row;
}

/** The situation in production: a dead primary and a live row nobody read. */
async function makeSplitAccount() {
  const user = await makeUser();
  const oldRow = await makeIntegration(user.id, {
    isConnected: false, isPrimary: true, accessToken: null, refreshToken: null,
  });
  const liveRow = await makeIntegration(user.id, { isConnected: true, isPrimary: false });
  return { user, oldRow, liveRow };
}

// ---- stubs ------------------------------------------------------------------

interface FakeGoogle {
  listCalls: { calendarId: string; accessToken: string | null }[];
  inserts: { calendarId: string }[];
  eventsByCalendar: Record<string, any[]>;
  /** Throw this from events.list while set (once if `once`). */
  listError?: { error: any; once?: boolean };
}

function installFakeGoogle(): FakeGoogle {
  const fake: FakeGoogle = { listCalls: [], inserts: [], eventsByCalendar: {} };

  (google as any).calendar = ({ auth }: any) => {
    const accessToken = auth?.credentials?.access_token ?? null;
    return {
      events: {
        list: async ({ calendarId }: any) => {
          fake.listCalls.push({ calendarId, accessToken });
          if (fake.listError) {
            const { error, once } = fake.listError;
            if (once) fake.listError = undefined;
            throw error;
          }
          return { data: { items: fake.eventsByCalendar[calendarId] || [] } };
        },
        insert: async ({ calendarId }: any) => {
          fake.inserts.push({ calendarId });
          return { data: { id: `created-${fake.inserts.length}` } };
        },
      },
      calendarList: {
        list: async () => ({
          data: {
            items: [
              { id: 'owner@example.com', summary: 'owner@example.com', primary: true, accessRole: 'owner' },
              { id: 'team@group.calendar.google.com', summary: 'Team', accessRole: 'writer' },
              { id: 'holidays@group.v.calendar.google.com', summary: 'Holidays', accessRole: 'reader' },
            ],
          },
        }),
      },
    };
  };

  return fake;
}

function googleEvent(id: string, start: Date, end: Date, extra: Record<string, any> = {}) {
  return {
    id,
    summary: `Event ${id}`,
    start: { dateTime: start.toISOString() },
    end: { dateTime: end.toISOString() },
    ...extra,
  };
}

function refreshSucceeds(type = 'google') {
  let calls = 0;
  const restore = setTokenRefresherForTests(type, async () => {
    calls++;
    return { access_token: `fresh-access-token-${calls}`, expiry_date: Date.now() + HOUR };
  });
  return { restore, calls: () => calls };
}

function refreshFails(error: any, type = 'google') {
  return setTokenRefresherForTests(type, async () => { throw error; });
}

const invalidGrant = () => Object.assign(new Error('invalid_grant'), {
  response: { status: 400, data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
});

// ---- tests ------------------------------------------------------------------

async function testSyncTargetsTheIntegrationItWasAskedFor() {
  console.log('\nSync reads the connected row, not the primary');
  const fake = installFakeGoogle();
  const refresh = refreshSucceeds();
  const { user, oldRow, liveRow } = await makeSplitAccount();

  const start = new Date(Date.now() + DAY);
  fake.eventsByCalendar['owner@example.com'] = [
    googleEvent('evt-1', start, new Date(start.getTime() + HOUR)),
    googleEvent('evt-2', new Date(start.getTime() + 2 * HOUR), new Date(start.getTime() + 3 * HOUR)),
    googleEvent('evt-cancelled', start, new Date(start.getTime() + HOUR), { status: 'cancelled' }),
  ];

  const before = Date.now();
  const outcome = await calendarSyncService.syncIntegrationDetailed(user.id, liveRow.id, 'google');
  const after = (await storage.getCalendarIntegration(liveRow.id))!;
  const events = await storage.getEvents(user.id);

  check('the connected, non-primary row syncs', outcome.ok === true, outcome);
  check('it reports what it fetched', outcome.result?.fetched === 2 && outcome.result?.created === 2, outcome.result);
  check('the expired token was refreshed first', refresh.calls() === 1);
  check('the API was called with the refreshed token', fake.listCalls[0]?.accessToken === 'fresh-access-token-1', fake.listCalls);
  check('the new token is saved', after.accessToken === 'fresh-access-token-1');
  check('the new expiry is saved', !!after.expiresAt && new Date(after.expiresAt).getTime() > Date.now());
  check('events are imported against the connected row',
    events.length === 2 && events.every(e => e.calendarIntegrationId === liveRow.id), events.length);
  check('last_synced moves after the fetch', !!after.lastSynced && new Date(after.lastSynced).getTime() >= before);
  check('status reads active with no error', after.status === IntegrationStatus.ACTIVE && !after.error);
  check('the dead primary is left untouched',
    (await storage.getCalendarIntegration(oldRow.id))!.isConnected === false);

  // Everything that falls back to "the user's Google calendar" must also land
  // on the working row, not the dead primary.
  const service = new GoogleCalendarService(user.id);
  check('the default Google calendar resolves to a connected row', await service.isAuthenticated());
  const target = await resolveCalendarTarget(user.id);
  check('bookings resolve to the connected row', target.integrationId === liveRow.id, target);

  refresh.restore();
}

async function testDeadGrantAsksForReconnect() {
  console.log('\nA revoked or expired grant shows as "Reconnect", not "Connected"');
  const fake = installFakeGoogle();
  const restore = refreshFails(invalidGrant());
  const user = await makeUser();
  const row = await makeIntegration(user.id, { isPrimary: true });

  const outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  const after = (await storage.getCalendarIntegration(row.id))!;

  check('the sync reports failure', outcome.ok === false);
  check('the outcome says reconnecting is required', outcome.reconnectRequired === true, outcome);
  check('the row is marked disconnected', after.isConnected === false);
  check('status is reconnect_required', after.status === IntegrationStatus.RECONNECT_REQUIRED, after.status);
  check('the error says why', !!after.error && /revoked|expired/i.test(after.error), after.error);
  check('last_synced did NOT move', new Date(after.lastSynced!).getTime() === LONG_AGO.getTime(), after.lastSynced);
  check('the provider was never called with a dead token', fake.listCalls.length === 0);

  // The helper itself throws the typed error callers branch on.
  const again = await makeIntegration(user.id, { calendarId: 'other@example.com' });
  let thrown: unknown;
  try { await ensureFreshAccessToken(again); } catch (err) { thrown = err; }
  check('ensureFreshAccessToken throws ReconnectRequiredError', thrown instanceof ReconnectRequiredError);

  const noRefreshToken = await makeIntegration(user.id, { calendarId: 'third@example.com', refreshToken: null });
  thrown = undefined;
  try { await ensureFreshAccessToken(noRefreshToken); } catch (err) { thrown = err; }
  check('an expired token with no refresh token also asks for reconnect',
    thrown instanceof ReconnectRequiredError &&
    (await storage.getCalendarIntegration(noRefreshToken.id))!.status === IntegrationStatus.RECONNECT_REQUIRED);

  restore();
}

async function testTransientFailuresDoNotDisconnect() {
  console.log('\nA transient failure keeps the connection and does not fake a sync');
  const fake = installFakeGoogle();

  // 1. The token endpoint is unreachable.
  let restore = refreshFails(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
  const user = await makeUser();
  const row = await makeIntegration(user.id, { isPrimary: true });

  let outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  let after = (await storage.getCalendarIntegration(row.id))!;
  check('a network error fails the sync', outcome.ok === false);
  check('but leaves the row connected', after.isConnected === true);
  check('and does not ask for a reconnect', outcome.reconnectRequired !== true && after.status === IntegrationStatus.ERROR, after.status);
  check('the error is recorded', !!after.error && after.error.includes('socket hang up'), after.error);
  check('last_synced did NOT move', new Date(after.lastSynced!).getTime() === LONG_AGO.getTime());
  restore();

  // 2. The token refreshes but the Calendar API errors.
  const refresh = refreshSucceeds();
  fake.listError = { error: Object.assign(new Error('Backend Error'), { response: { status: 500, data: {} } }) };
  outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  after = (await storage.getCalendarIntegration(row.id))!;
  check('an API error fails the sync', outcome.ok === false);
  check('the refreshed token is still saved', after.accessToken === 'fresh-access-token-1');
  check('last_synced still did NOT move', new Date(after.lastSynced!).getTime() === LONG_AGO.getTime());
  check('status is error, connection kept', after.status === IntegrationStatus.ERROR && after.isConnected === true);

  // 3. It recovers by itself on the next attempt.
  fake.listError = undefined;
  outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  after = (await storage.getCalendarIntegration(row.id))!;
  check('the next sync succeeds', outcome.ok === true);
  check('and clears the error', after.status === IntegrationStatus.ACTIVE && !after.error);
  check('and only now moves last_synced', new Date(after.lastSynced!).getTime() > LONG_AGO.getTime());
  refresh.restore();
}

async function testRejectedTokenIsRefreshedOnce() {
  console.log('\nA token the provider rejects is refreshed and retried');
  const fake = installFakeGoogle();
  const refresh = refreshSucceeds();
  const user = await makeUser();
  // Not expired by our clock, but revoked at Google.
  const row = await makeIntegration(user.id, { expiresAt: new Date(Date.now() + HOUR), isPrimary: true });

  fake.listError = {
    once: true,
    error: Object.assign(new Error('Invalid Credentials'), { response: { status: 401, data: {} } }),
  };
  const outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  check('the sync succeeds after one retry', outcome.ok === true, outcome);
  check('exactly one refresh was made', refresh.calls() === 1);
  check('the retry used the new token',
    fake.listCalls.length === 2 && fake.listCalls[1].accessToken === 'fresh-access-token-1', fake.listCalls);
  refresh.restore();

  // Rejected again with a brand-new token: the grant no longer covers calendars.
  const second = refreshSucceeds();
  const other = await makeIntegration(user.id, {
    calendarId: 'second@example.com', expiresAt: new Date(Date.now() + HOUR),
  });
  fake.listError = { error: Object.assign(new Error('Invalid Credentials'), { response: { status: 401, data: {} } }) };
  const dead = await calendarSyncService.syncIntegrationDetailed(user.id, other.id, 'google');
  const after = (await storage.getCalendarIntegration(other.id))!;
  check('a second rejection asks for reconnect',
    dead.ok === false && dead.reconnectRequired === true && after.status === IntegrationStatus.RECONNECT_REQUIRED, after.status);
  fake.listError = undefined;
  second.restore();
}

async function testPrimaryFollowsTheWorkingConnection() {
  console.log('\nPrimary moves to the connected calendar');
  const { user, oldRow, liveRow } = await makeSplitAccount();
  await storage.updateSettings(user.id, { defaultCalendar: 'google', defaultCalendarIntegrationId: oldRow.id });

  await ensurePrimaryIsConnected(user.id, 'google');

  check('the dead row loses the primary flag', (await storage.getCalendarIntegration(oldRow.id))!.isPrimary === false);
  check('the connected row becomes primary', (await storage.getCalendarIntegration(liveRow.id))!.isPrimary === true);
  const settings = await storage.getSettings(user.id);
  check('the default calendar setting follows it', settings?.defaultCalendarIntegrationId === liveRow.id, settings?.defaultCalendarIntegrationId);

  // And when the primary's grant dies while another calendar still works.
  const restore = refreshFails(invalidGrant());
  const user2 = await makeUser();
  const dying = await makeIntegration(user2.id, { isPrimary: true });
  const healthy = await makeIntegration(user2.id, {
    calendarId: 'healthy@example.com', expiresAt: new Date(Date.now() + HOUR),
  });
  await calendarSyncService.syncIntegration(user2.id, dying.id, 'google');
  check('a primary that needs reconnecting hands the flag to a healthy calendar',
    (await storage.getCalendarIntegration(healthy.id))!.isPrimary === true &&
    (await storage.getCalendarIntegration(dying.id))!.isPrimary === false);
  restore();
}

async function testBusyExternalEventHidesTheSlot() {
  console.log('\nA slot that is busy on the external calendar is not offered');
  const fake = installFakeGoogle();
  const refresh = refreshSucceeds();
  const { user, liveRow } = await makeSplitAccount();

  // Next Wednesday, 10:00-11:00 UTC - inside default working hours.
  const day = new Date();
  day.setUTCDate(day.getUTCDate() + ((3 - day.getUTCDay() + 7) % 7 || 7));
  day.setUTCHours(0, 0, 0, 0);
  const busyStart = new Date(day.getTime() + 10 * HOUR);
  const busyEnd = new Date(day.getTime() + 11 * HOUR);
  const dayEnd = new Date(day.getTime() + DAY - 1);

  const slotsBefore = await teamSchedulingService.findCommonAvailability([user.id], day, dayEnd, 30, 0, 0, 'UTC');
  const overlaps = (s: { start: Date; end: Date }) => s.start < busyEnd && s.end > busyStart;
  check('10:00 is on offer while the calendar is empty', slotsBefore.some(overlaps), slotsBefore.length);

  // The host accepts a meeting in Google. Nothing is told to SmartScheduler;
  // loading availability must pick it up through the connected row.
  fake.eventsByCalendar['owner@example.com'] = [googleEvent('busy-1', busyStart, busyEnd)];
  const slotsAfter = await teamSchedulingService.findCommonAvailability([user.id], day, dayEnd, 30, 0, 0, 'UTC');

  check('the busy hour is gone from availability', !slotsAfter.some(overlaps),
    slotsAfter.filter(overlaps).map(s => s.start.toISOString()));
  check('the rest of the day is still offered', slotsAfter.length > 0 && slotsAfter.length < slotsBefore.length,
    { before: slotsBefore.length, after: slotsAfter.length });
  check('the event came in through the connected row',
    (await storage.getEvents(user.id)).some(e => e.externalId === 'busy-1' && e.calendarIntegrationId === liveRow.id));

  refresh.restore();
}

async function testCalendarSelection() {
  console.log('\nCalendar picker: which calendars block time, which one gets bookings');
  const fake = installFakeGoogle();
  const user = await makeUser();
  const row = await makeIntegration(user.id, {
    isPrimary: true,
    expiresAt: new Date(Date.now() + HOUR),
    settings: {
      conflictCalendarIds: ['owner@example.com', 'team@group.calendar.google.com'],
      writeCalendarId: 'team@group.calendar.google.com',
    },
  });

  const start = new Date(Date.now() + DAY);
  const end = new Date(start.getTime() + HOUR);
  fake.eventsByCalendar['owner@example.com'] = [googleEvent('own-1', start, end), googleEvent('shared-1', start, end)];
  fake.eventsByCalendar['team@group.calendar.google.com'] = [googleEvent('team-1', start, end), googleEvent('shared-1', start, end)];

  const outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'google');
  const ids = (await storage.getEvents(user.id)).map(e => e.externalId).sort();

  check('every selected calendar is read',
    fake.listCalls.map(c => c.calendarId).sort().join() === 'owner@example.com,team@group.calendar.google.com', fake.listCalls);
  check('an event on two calendars is imported once', ids.join() === 'own-1,shared-1,team-1', ids);
  check('the count reflects distinct events', outcome.result?.fetched === 3, outcome.result);

  const service = new GoogleCalendarService(user.id);
  await service.createEvent({
    userId: user.id, title: 'Booking', description: '', startTime: start, endTime: end,
    calendarIntegrationId: row.id, calendarType: 'google',
  } as any);
  check('bookings are written to the chosen calendar',
    fake.inserts.length === 1 && fake.inserts[0].calendarId === 'team@group.calendar.google.com', fake.inserts);

  const calendars = await service.listCalendars(row.id);
  check('the picker lists the account calendars', calendars.length === 3 && calendars[0].primary === true, calendars);
  check('read-only calendars are flagged', calendars.find(c => c.name === 'Holidays')?.canWrite === false);

  // Unticking a calendar drops its events on the next sync.
  await storage.updateCalendarIntegration(row.id, {
    settings: { conflictCalendarIds: ['owner@example.com'], writeCalendarId: 'owner@example.com' },
  });
  await calendarSyncService.syncIntegration(user.id, row.id, 'google');
  const remaining = (await storage.getEvents(user.id)).filter(e => e.externalId && !e.externalId.startsWith('created-'));
  check('an unticked calendar stops blocking time',
    remaining.map(e => e.externalId).sort().join() === 'own-1,shared-1', remaining.map(e => e.externalId));
}

async function testZoomDeadGrant() {
  console.log('\nZoom: an expired refresh token asks for reconnect');
  const restore = refreshFails(Object.assign(new Error('Request failed with status code 400'), {
    response: { status: 400, data: { reason: 'Invalid Token!', error: 'invalid_grant' } },
  }), 'zoom');
  const user = await makeUser();
  const row = await makeIntegration(user.id, { type: 'zoom', calendarId: 'zoom-user-1', isPrimary: true });

  const zoom = new ZoomService(user.id);
  check('Zoom no longer initialises', (await zoom.initialize()) === false);
  const after = (await storage.getCalendarIntegration(row.id))!;
  check('the Zoom row asks for reconnect',
    after.isConnected === false && after.status === IntegrationStatus.RECONNECT_REQUIRED && !!after.error, after);

  const outcome = await calendarSyncService.syncIntegrationDetailed(user.id, row.id, 'zoom');
  check('the connection test reports it', outcome.ok === false, outcome);
  restore();
}

// A minimal stand-in for an express request with a server-side session.
function fakeRequest(userId?: number) {
  const session: any = { userId, save: (cb: (err?: unknown) => void) => cb() };
  return { session } as any;
}

async function rejects(fn: () => Promise<unknown>): Promise<string | null> {
  try { await fn(); return null; } catch (err) { return err instanceof Error ? err.name : 'error'; }
}

async function testOAuthState() {
  console.log('\nOAuth state: random, signed, single-use, tied to the user');
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret';

  const req = fakeRequest(25);
  const first = await createOAuthState(req, 'google', { name: 'Work', origin: 'smart-scheduler.ai' });
  const second = await createOAuthState(req, 'google', { origin: 'smart-scheduler.ai' });

  check('two connect attempts get different states', first !== second);
  check('the state is opaque (no origin or name in it)', !first.includes('smart-scheduler') && !first.includes('Work'));
  check('the nonce carries at least 128 bits', first.split('.')[0].length >= 22, first.split('.')[0].length);

  const context = await consumeOAuthState(req, 'google', first);
  check('a genuine callback gets its context back', context.name === 'Work' && context.origin === 'smart-scheduler.ai', context);
  check('a state cannot be replayed', (await rejects(() => consumeOAuthState(req, 'google', first))) === 'OAuthStateError');

  // The attack this closes: an attacker starts a flow in THEIR session and
  // feeds the victim the resulting callback URL.
  const attacker = fakeRequest(99);
  const attackerState = await createOAuthState(attacker, 'google', {});
  check("another account's state is rejected",
    (await rejects(() => consumeOAuthState(req, 'google', attackerState))) === 'OAuthStateError');

  // Same person, different account in the same browser (the super-admin case):
  // a flow started as one account must not complete as another.
  const switched = fakeRequest(25);
  const stateAs25 = await createOAuthState(switched, 'google', {});
  switched.session.userId = 31;
  check('a flow started as one account cannot finish as another',
    (await rejects(() => consumeOAuthState(switched, 'google', stateAs25))) === 'OAuthStateError');

  const forProvider = await createOAuthState(req, 'google', {});
  check('a Google state is not valid for Outlook',
    (await rejects(() => consumeOAuthState(req, 'outlook', forProvider))) === 'OAuthStateError');

  const tampered = await createOAuthState(req, 'google', {});
  const [nonce, signature] = tampered.split('.');
  const flipped = signature.slice(0, -1) + (signature.endsWith('A') ? 'B' : 'A');
  check('a tampered signature is rejected',
    (await rejects(() => consumeOAuthState(req, 'google', `${nonce}.${flipped}`))) === 'OAuthStateError');

  check('the old constant state is rejected',
    (await rejects(() => consumeOAuthState(req, 'google', '{"origin":"smart-scheduler.ai"}'))) === 'OAuthStateError');
  check('a missing state is rejected',
    (await rejects(() => consumeOAuthState(req, 'google', undefined))) === 'OAuthStateError');

  const expiring = await createOAuthState(req, 'google', {});
  req.session.oauthStates[expiring.split('.')[0]].createdAt = Date.now() - OAUTH_STATE_TTL_MS - 1000;
  check('an expired state is rejected',
    (await rejects(() => consumeOAuthState(req, 'google', expiring))) === 'OAuthStateError');

  check('no session means no state',
    (await rejects(() => createOAuthState(fakeRequest(undefined), 'google', {}))) === 'OAuthStateError');
}

async function main() {
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('This test runs against the in-memory store; unset USE_POSTGRES / NODE_ENV.');
    process.exitCode = 2;
    return;
  }


  await testSyncTargetsTheIntegrationItWasAskedFor();
  await testDeadGrantAsksForReconnect();
  await testTransientFailuresDoNotDisconnect();
  await testRejectedTokenIsRefreshedOnce();
  await testPrimaryFollowsTheWorkingConnection();
  await testBusyExternalEventHidesTheSlot();
  await testCalendarSelection();
  await testZoomDeadGrant();
  await testOAuthState();

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  // Poller timers and the email client can hold the loop open.
  setTimeout(() => process.exit(process.exitCode ?? 0), 100);
});
