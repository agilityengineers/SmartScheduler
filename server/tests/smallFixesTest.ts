/**
 * Checks on the smaller fixes from the December 2026 functional review:
 *
 *  - an in-person booking link has to have a location;
 *  - the reminder preview read "start in 15 minutes before";
 *  - Admin > Organizations / Teams showed 0 teams, 0 users, 0 members;
 *  - Settings > Webhooks was worded for one named partner product;
 *  - Scheduling ("/") and Booking Links ("/booking") were two screens for the
 *    same rows, under two names;
 *  - Settings > Notifications held the admin Email Service Tester;
 *  - Settings > Out of Office has to get an answer from /api/out-of-office.
 *
 * Run with:  npx tsx server/tests/smallFixesTest.ts
 * Uses the in-memory storage; needs no database. (The Edit Booking Link
 * dialog's width is a layout question and is checked in the browser:
 * e2e/review-fixes.spec.ts.)
 */
import express from 'express';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import type { AddressInfo } from 'net';
import {
  locationError, locationErrorForUpdate, LOCATION_REQUIRED_MESSAGE,
} from '../../shared/bookingLinkRules';
import { reminderLeadTime, reminderStartPhrase } from '../../client/src/lib/reminderText';
import { matchesBookingLinkSearch } from '../../client/src/lib/bookingLinkSearch';
import { countMembership } from '../utils/membershipCounts';

delete process.env.USE_POSTGRES;
process.env.NODE_ENV = 'test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const source = (file: string) => readFileSync(path.join(root, file), 'utf8');

let failures = 0;
const say = console.log;
const sayError = console.error;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    say(`  ok    ${name}`);
  } else {
    failures++;
    sayError(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

async function main(): Promise<void> {
  /* ------------------------------------------- in-person needs a location --- */

  say('an in-person booking link needs a location');

  check('in-person with no location', locationError('in-person', ''), LOCATION_REQUIRED_MESSAGE);
  check('in-person with only spaces', locationError('in-person', '   '), LOCATION_REQUIRED_MESSAGE);
  check('in-person with null', locationError('in-person', null), LOCATION_REQUIRED_MESSAGE);
  check('in-person with a location', locationError('in-person', '12 Main St, Suite 4'), null);
  check('no meeting type means in-person (the column default)', locationError(undefined, ''), LOCATION_REQUIRED_MESSAGE);
  check('Zoom needs no location', locationError('zoom', ''), null);
  check('Google Meet needs no location', locationError('google-meet', null), null);
  check('a custom URL needs no location', locationError('custom', undefined), null);

  const legacy = { meetingType: 'in-person', location: null };
  check('update: switching to in-person without a location is refused',
    locationErrorForUpdate({ meetingType: 'zoom', location: null }, { meetingType: 'in-person' }), LOCATION_REQUIRED_MESSAGE);
  check('update: switching to in-person with one is fine',
    locationErrorForUpdate({ meetingType: 'zoom', location: null }, { meetingType: 'in-person', location: 'Office' }), null);
  check('update: clearing the location of an in-person link is refused',
    locationErrorForUpdate({ meetingType: 'in-person', location: 'Office' }, { location: '' }), LOCATION_REQUIRED_MESSAGE);
  check('update: the stored location counts when only the type is sent',
    locationErrorForUpdate({ meetingType: 'zoom', location: 'Office' }, { meetingType: 'in-person' }), null);
  check('update: an unrelated change to an older link without a location still saves',
    locationErrorForUpdate(legacy, { title: 'Renamed' } as any), null);
  check('update: but saving its type or location asks for one',
    locationErrorForUpdate(legacy, { meetingType: 'in-person', location: '' }), LOCATION_REQUIRED_MESSAGE);
  check('update: moving off in-person needs none',
    locationErrorForUpdate(legacy, { meetingType: 'zoom', location: '' }), null);

  const routes = source('server/routes.ts');
  check('the create route applies the rule', routes.includes('locationError(bookingLinkData.meetingType, bookingLinkData.location)'), true);
  check('the update route applies the rule', routes.includes('locationErrorForUpdate(bookingLink, req.body ?? {})'), true);
  check('the form applies the same rule', source('client/src/pages/BookingLinks.tsx').includes('locationError(values.meetingType, values.location)'), true);

  /* ------------------------------------------------- reminder preview --- */

  say('reminder preview wording');

  check('15 minutes', `Your meeting is scheduled to start ${reminderStartPhrase(15)}.`,
    'Your meeting is scheduled to start in 15 minutes.');
  check('never "before"', [0, 5, 15, 60, 120, 1440, 2880].some(m => /before/.test(reminderStartPhrase(m))), false);
  check('durations',
    [1, 5, 60, 90, 120, 1440, 2880].map(reminderLeadTime),
    ['1 minute', '5 minutes', '1 hour', '1 hour 30 minutes', '2 hours', '1 day', '2 days']);
  check('at the time of the event', `Starts ${reminderStartPhrase(0)}`, 'Starts now');
  const reminderScreen = source('client/src/components/settings/ReminderSettings.tsx');
  check('the screen no longer builds the sentence from "…before"',
    /start in \{formatReminderTime|Starts in \{formatReminderTime/.test(reminderScreen), false);

  /* ----------------------------------------------------- admin counts --- */

  say('admin organization and team counts');

  // The case from the review: user 33 is in organization 3, team 3.
  const reviewCounts = countMembership(
    [{ organizationId: 3, teamId: 3 }, { organizationId: null, teamId: null }],
    [{ id: 3, organizationId: 3 }]
  );
  check('organization 3 has 1 team and 1 user', reviewCounts.organizations[3], { teams: 1, users: 1 });
  check('team 3 has 1 member', reviewCounts.teams[3], { members: 1 });

  const counts = countMembership(
    [
      { organizationId: 1, teamId: 10 }, { organizationId: 1, teamId: 10 },
      { organizationId: 1, teamId: null }, { organizationId: 2, teamId: 20 },
      { organizationId: 2, teamId: 999 },   // points at a team that is gone
    ],
    [{ id: 10, organizationId: 1 }, { id: 11, organizationId: 1 }, { id: 20, organizationId: 2 }]
  );
  check('users and teams per organization', counts.organizations, { 1: { teams: 2, users: 3 }, 2: { teams: 1, users: 2 } });
  check('members per team, an empty team included', counts.teams, { 10: { members: 2 }, 11: { members: 0 }, 20: { members: 1 } });
  check('nothing at all', countMembership([], []), { organizations: {}, teams: {} });

  const admin = source('client/src/pages/AdminDashboard.tsx');
  check('the tables no longer print a literal 0', /<TableCell>0<\/TableCell>/.test(admin), false);

  /* -------------------------------------------------------- wording --- */

  say('wording');

  check('Settings > Webhooks names no particular partner product',
    /brand voice/i.test(source('client/src/components/settings/WebhookIntegrations.tsx')), false);

  const settings = source('client/src/pages/Settings.tsx');
  check('Settings no longer shows the Email Service Tester', /EmailTester/.test(settings), false);
  check('Settings > Notifications shows notification preferences', /<NotificationPreferences \/>/.test(settings), true);
  check('the Email Service Tester is under Admin', /<EmailTester \/>/.test(admin), true);

  const home = source('client/src/pages/Home.tsx');
  check('"/" sends a signed-in user to the one Booking Links screen', home.includes('<Redirect to="/booking"'), true);
  check('and no longer lists booking links itself', /api\/booking|Event types|Scheduling<|BookingLinkCard/.test(home), false);
  const nav = ['Sidebar', 'NavigationDrawer', 'MobileNavigation'].map(f => source(`client/src/components/layout/${f}.tsx`));
  check('the navigation calls it Booking Links and points at /booking',
    nav.map(n => [/>Scheduling<|label: 'Scheduling'/.test(n), n.includes('/booking')]),
    [[false, true], [false, true], [false, true]]);

  check('search matches title, slug and description',
    ['intro', 'DISCOVERY', 'quarterly', 'zzz', '  '].map(q => matchesBookingLinkSearch(
      { title: 'Intro call', slug: 'discovery-blueprint', description: 'Quarterly review' }, q)),
    [true, true, true, false, true]);

  /* ---------------------------------------------------- over HTTP --- */

  console.log = () => {};
  const { storage } = await import('../storage');
  const { default: adminCountsRoutes } = await import('../routes/adminCounts');
  const { default: outOfOfficeRoutes } = await import('../routes/outOfOffice');

  const stamp = Date.now();
  const org = await storage.createOrganization({ name: `Counted ${stamp}` } as any);
  const otherOrg = await storage.createOrganization({ name: `Other ${stamp}` } as any);
  const team = await storage.createTeam({ name: `Team ${stamp}`, organizationId: org.id } as any);
  await storage.createTeam({ name: `Other team ${stamp}`, organizationId: otherOrg.id } as any);
  const makeUser = (name: string, role: string, organizationId: number | null, teamId: number | null = null) =>
    storage.createUser({
      username: `${name}${stamp}`, password: 'x', email: `${name}${stamp}@example.com`, role, organizationId, teamId,
    } as any);
  const platformAdmin = await makeUser('counts-admin', 'admin', null);
  const companyAdmin = await makeUser('counts-co', 'company_admin', org.id);
  const member = await makeUser('counts-member', 'user', org.id, team.id);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = Number(req.headers['x-test-user']);
    (req as any).session = id ? { userId: id } : {};
    if (id) (req as any).userId = id;
    next();
  });
  app.use('/api/admin/counts', adminCountsRoutes);
  app.use('/api/out-of-office', outOfOfficeRoutes);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (as: { id: number } | null, url: string) => {
    const started = Date.now();
    const res = await fetch(`${base}${url}`, {
      headers: as ? { 'x-test-user': String(as.id) } : {},
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any, ms: Date.now() - started };
  };

  try {
    console.log = say;
    say('GET /api/admin/counts');
    console.log = () => {};

    const all = await get(platformAdmin, '/api/admin/counts');
    check('a platform admin sees the organization\'s teams and users',
      [all.status, all.body.organizations[org.id]], [200, { teams: 1, users: 2 }]);
    check('and the team\'s members', all.body.teams[team.id], { members: 1 });
    check('and other organizations', all.body.organizations[otherOrg.id], { teams: 1, users: 0 });

    const own = await get(companyAdmin, '/api/admin/counts');
    check('a company admin sees their own organization',
      [own.status, own.body.organizations[org.id]], [200, { teams: 1, users: 2 }]);
    check('and not another', own.body.organizations[otherOrg.id], undefined);
    check('an ordinary member is refused', (await get(member, '/api/admin/counts')).status, 403);
    check('nobody signed in', (await get(null, '/api/admin/counts')).status, 401);

    console.log = say;
    say('GET /api/out-of-office');
    console.log = () => {};

    const none = await get(member, '/api/out-of-office');
    check('answers with an empty list for a user with no entries', [none.status, none.body], [200, []]);
    check('and does so promptly', none.ms < 2000, true);
    await storage.createOutOfOfficeEntry({
      userId: member.id, startDate: '2026-12-24', endDate: '2026-12-26', reason: 'Holiday', isActive: true,
    } as any);
    const some = await get(member, '/api/out-of-office');
    check('and with the user\'s entries once there are some',
      [some.status, some.body.map((e: any) => e.reason)], [200, ['Holiday']]);
    check('another user does not see them', (await get(companyAdmin, '/api/out-of-office')).body, []);
  } finally {
    console.log = say;
    server.close();
  }

  if (failures > 0) {
    sayError(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    say('\nall checks passed');
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(err => {
  sayError(err);
  process.exit(1);
});
