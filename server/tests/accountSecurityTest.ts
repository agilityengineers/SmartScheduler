/**
 * Checks on the account-security fixes:
 *
 *  1. Seed/demo accounts (example.com emails, passwords published in this
 *     repository) are found, checked for a default password, and disabled on
 *     a production boot. A disabled account cannot sign in.
 *  2. Auto-login links have a maximum lifetime. Links that had no expiry are
 *     revoked if they were never used; ones in use are left working and
 *     flagged for an administrator - never revoked automatically.
 *  3. Deleting an account removes or hands over what it owned, so no booking
 *     link is left pointing at a host who no longer exists.
 *
 * Parts 1-3 run against in-memory storage. The deletion and orphan-cleanup
 * SQL is also run against Postgres when DATABASE_URL is set, inside a
 * throwaway schema that is dropped at the end.
 *
 * Run with:  npx tsx server/tests/accountSecurityTest.ts
 *            DATABASE_URL=postgres://... npx tsx server/tests/accountSecurityTest.ts
 */
import bcrypt from 'bcrypt';
import express from 'express';
import session from 'express-session';
import type { AddressInfo } from 'net';
import pkg from 'pg';
import { storage } from '../storage';
import { ensureSchema } from '../schemaGuard';
import {
  auditSeedAccounts, disableAccount, enableAccount, isAccountDisabled, isSeedAccount,
  lockDownSeedAccounts, shouldLockDownSeedAccounts,
} from '../utils/accountAccess';
import { autoLoginService, expiryFor, maxLifetimeDays, reviewStatus } from '../utils/autoLoginService';
import autoLoginRoutes from '../routes/autoLogin';
import { cleanupOrphanedBookingLinks, deleteUserAndData } from '../utils/accountCleanup';

const { Client } = pkg;
const DAY = 24 * 60 * 60 * 1000;

let failures = 0;

// Kept so results still print while the code under test is being silenced.
const say = console.log.bind(console);
const sayError = console.error.bind(console);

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

const quiet = async <T>(run: () => Promise<T>): Promise<T> => {
  const saved = [console.log, console.warn, console.error];
  console.log = console.warn = console.error = () => {};
  try { return await run(); } finally { [console.log, console.warn, console.error] = saved; }
};

// Low cost factor keeps the checks quick; the comparison works the same.
const hash = (password: string) => bcrypt.hash(password, 4);
const stamp = Date.now();
let n = 0;

async function user(username: string, email: string, password: string, extra: Record<string, unknown> = {}) {
  n++;
  return storage.createUser({
    username: `${username}${stamp}${n}`, email: email.replace('@', `${stamp}${n}@`), password: await hash(password),
    emailVerified: true, ...extra,
  } as any);
}

async function seedAccounts(): Promise<void> {
  console.log('seed accounts');

  const admin = await user('admin', 'admin@example.com', 'adminpass', { role: 'admin' });
  const company = await user('companyadmin', 'companyadmin@example.com', 'companypass', { role: 'company_admin' });
  const manager = await user('teammanager', 'teammanager@example.com', 'a-password-someone-changed', { role: 'team_manager' });
  const tester = await user('testuser', 'testuser@example.com', 'password', { role: 'user' });
  const customer = await user('jordan', 'jordan@customer-company.com', 'password', { role: 'user' });
  const seedIds = [admin.id, company.id, manager.id, tester.id];

  check('accounts at example.com are recognised as seed accounts',
    [isSeedAccount(admin), isSeedAccount(tester), isSeedAccount(customer)], [true, true, false]);

  const mine = async () => (await auditSeedAccounts()).filter(a => seedIds.includes(a.id));
  check('the audit reports which still have a published password',
    (await mine()).map(a => [a.role, a.disabled, a.defaultPassword]), [
      ['admin', false, true],
      ['company_admin', false, true],
      ['team_manager', false, false],
      ['user', false, true],
    ]);

  const env = { NODE_ENV: process.env.NODE_ENV, KEEP: process.env.KEEP_SEED_ACCOUNTS };
  process.env.NODE_ENV = 'production'; delete process.env.KEEP_SEED_ACCOUNTS;
  const inProduction = shouldLockDownSeedAccounts();
  process.env.KEEP_SEED_ACCOUNTS = 'true';
  const keptOnPurpose = shouldLockDownSeedAccounts();
  process.env.NODE_ENV = 'development'; delete process.env.KEEP_SEED_ACCOUNTS;
  const inDevelopment = shouldLockDownSeedAccounts();
  process.env.NODE_ENV = env.NODE_ENV;
  if (env.KEEP !== undefined) process.env.KEEP_SEED_ACCOUNTS = env.KEEP;
  check('they are locked down on a production boot, not in development, and not when kept on purpose',
    [inProduction, inDevelopment, keptOnPurpose], [true, false, false]);

  const refused = await lockDownSeedAccounts();
  check('nothing is disabled while no real administrator exists',
    [refused.disabled.length, refused.skipped], [0, 'no other active administrator exists; create one first']);
  check('so the seed admin can still sign in', isAccountDisabled(await storage.getUser(admin.id)), false);

  const owner = await user('cwilliams', 'owner@real-company.com', 'a-real-password', { role: 'admin' });
  const link = await storage.createAutoLoginToken({ token: `seed-link-${stamp}`, userId: admin.id, createdByUserId: admin.id, expiresAt: new Date(Date.now() + DAY) } as any);

  const locked = await lockDownSeedAccounts();
  check('with a real administrator present, every seed account is disabled',
    locked.disabled.map(a => a.id).sort(), [...seedIds].sort());
  check('none of them can sign in',
    (await Promise.all(seedIds.map(id => storage.getUser(id)))).map(u => isAccountDisabled(u)), [true, true, true, true]);
  check('a default password no longer opens the account',
    await bcrypt.compare('adminpass', (await storage.getUser(admin.id))!.password), false);
  check('a password someone had already changed is left as it was',
    await bcrypt.compare('a-password-someone-changed', (await storage.getUser(manager.id))!.password), true);
  check('login links for a disabled account are revoked',
    (await storage.getAutoLoginToken(link.id))?.revokedAt !== null, true);
  check('real accounts are untouched',
    [isAccountDisabled(await storage.getUser(owner.id)), isAccountDisabled(await storage.getUser(customer.id))], [false, false]);
  check('running it again changes nothing', (await lockDownSeedAccounts()).disabled, []);

  await enableAccount(admin.id);
  check('re-enabling does not bring the default password back',
    [isAccountDisabled(await storage.getUser(admin.id)), await bcrypt.compare('adminpass', (await storage.getUser(admin.id))!.password)],
    [false, false]);
  await disableAccount(admin.id, 'test');
}

async function autoLoginLinks(): Promise<void> {
  console.log('auto-login links');

  const from = new Date('2026-12-06T12:00:00Z');
  check('the maximum lifetime is 30 days', maxLifetimeDays(), 30);
  check('a short link keeps its length', expiryFor('15m', from).toISOString(), '2026-12-06T12:15:00.000Z');
  check('"no expiry" now means the maximum', expiryFor(null, from).toISOString(), '2027-01-05T12:00:00.000Z');
  process.env.AUTO_LOGIN_MAX_DAYS = '7';
  check('a request longer than the configured maximum is cut to it', expiryFor('30d', from).toISOString(), '2026-12-13T12:00:00.000Z');
  delete process.env.AUTO_LOGIN_MAX_DAYS;

  const admin = await user('linkadmin', 'linkadmin@real-company.com', 'x', { role: 'admin' });
  const target = await user('advisor', 'advisor@real-company.com', 'x');

  const created = await quiet(() => autoLoginService.generateToken(target.id, admin.id, null));
  const lifetime = new Date(created.autoLoginToken.expiresAt!).getTime() - Date.now();
  check('a new link always has an expiry, at most 30 days out',
    [created.autoLoginToken.expiresAt !== null, lifetime <= 30 * DAY, lifetime > 30 * DAY - 60000], [true, true, true]);

  // Links as they exist in production: created with no expiry.
  const neverUsed = await storage.createAutoLoginToken({ token: `never-used-${stamp}`, userId: target.id, createdByUserId: admin.id, expiresAt: null } as any);
  const inUse = await storage.createAutoLoginToken({ token: `in-use-${stamp}`, userId: target.id, createdByUserId: admin.id, expiresAt: null } as any);
  await storage.updateAutoLoginToken(inUse.id, { useCount: 12, lastUsedAt: new Date(Date.now() - 2 * DAY) });

  check('each is classified', [reviewStatus(neverUsed), reviewStatus((await storage.getAutoLoginToken(inUse.id))!), reviewStatus(created.autoLoginToken)],
    ['unused', 'in_use', 'ok']);

  const policy = await quiet(() => autoLoginService.enforcePolicy());
  check('the never-used link with no expiry is revoked', policy.revoked.includes(neverUsed.id), true);
  check('the one in use is NOT revoked, only reported', [policy.revoked.includes(inUse.id), policy.needsReview.includes(inUse.id)], [false, true]);
  check('the revoked link no longer signs anyone in',
    (await quiet(() => autoLoginService.validateToken(neverUsed.token))).reason, 'revoked');
  check('the link in use still works',
    (await quiet(() => autoLoginService.validateToken(inUse.token))).valid, true);

  const again = await quiet(() => autoLoginService.enforcePolicy());
  check('a second run revokes nothing more and still reports it', [again.revoked, again.needsReview.includes(inUse.id)], [[], true]);

  // The admin API, as the dashboard calls it.
  const app = express();
  app.use(express.json());
  app.use(session({ secret: 'test', resave: false, saveUninitialized: false }));
  app.use('/api/admin/auto-login', (req, _res, next) => { (req as any).userId = admin.id; next(); }, autoLoginRoutes.admin);
  app.use('/api/auto-login', autoLoginRoutes.public);
  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (path: string, body?: unknown) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
  });

  try {
    await quiet(async () => {
      const forever = await post('/api/admin/auto-login', { userId: target.id, expiresIn: 'indefinite' });
      check('the API refuses an unknown duration', forever.status, 400);

      const viaApi = await (await post('/api/admin/auto-login', { userId: target.id, expiresIn: null })).json() as any;
      check('a link requested with no expiry gets one', viaApi.expiresAt !== null, true);

      const listed = await (await fetch(`${base}/api/admin/auto-login`)).json() as any[];
      check('the admin list flags the link that needs a decision',
        listed.filter(t => t.needsReview).map(t => t.id), [inUse.id]);

      const expire = await post(`/api/admin/auto-login/${inUse.id}/expire`);
      const after = await storage.getAutoLoginToken(inUse.id);
      check('an administrator can give it the maximum lifetime instead of revoking it',
        [expire.status, after?.expiresAt !== null, after?.revokedAt], [200, true, null]);
      check('after which nothing needs review', (await autoLoginService.enforcePolicy()).needsReview.includes(inUse.id), false);

      const works = await fetch(`${base}/api/auto-login/${inUse.token}`, { redirect: 'manual' });
      check('the link signs its user in', works.headers.get('location'), '/');

      await disableAccount(target.id, 'left the company');
      const fresh = await storage.createAutoLoginToken({ token: `for-disabled-${stamp}`, userId: target.id, createdByUserId: admin.id, expiresAt: new Date(Date.now() + DAY) } as any);
      const blocked = await fetch(`${base}/api/auto-login/${fresh.token}`, { redirect: 'manual' });
      check('a link for a disabled account does not', blocked.headers.get('location'), '/login?error=invalid_link');
      const refused = await post('/api/admin/auto-login', { userId: target.id, expiresIn: '1h' });
      check('and a new one cannot be created for it', refused.status, 400);
    });
  } finally {
    server.close();
  }
}

async function deletionInMemory(): Promise<void> {
  console.log('deleting an account (in-memory storage)');

  const team = await storage.createTeam({ name: `Advisors ${stamp}`, organizationId: 1 } as any);
  const leaving = await user('leaving', 'leaving@real-company.com', 'x', { teamId: team.id });
  const manager = await user('manager', 'manager@real-company.com', 'x', { teamId: team.id, role: 'team_manager' });
  const bystander = await user('bystander', 'bystander@real-company.com', 'x');

  const personal = await storage.createBookingLink({ userId: leaving.id, slug: `virtual-coffee-${stamp}`, title: 'Virtual coffee', duration: 30 } as any);
  const teamLink = await storage.createBookingLink({
    userId: leaving.id, slug: `team-intro-${stamp}`, title: 'Team intro', duration: 30,
    isTeamBooking: true, teamId: team.id, teamMemberIds: [leaving.id, manager.id],
  } as any);
  const others = await storage.createBookingLink({ userId: bystander.id, slug: `virtual-coffee-${stamp}`, title: 'Mine', duration: 30 } as any);
  const integration = await storage.createCalendarIntegration({ userId: leaving.id, type: 'google', name: 'Work', accessToken: 'a', refreshToken: 'r', isConnected: true } as any);
  const token = await storage.createAutoLoginToken({ token: `leaving-${stamp}`, userId: leaving.id, createdByUserId: manager.id, expiresAt: new Date(Date.now() + DAY) } as any);
  await storage.createSettings({ userId: leaving.id } as any);

  check('the account is deleted', await storage.deleteUser(leaving.id), true);
  check('its personal booking link goes with it', await storage.getBookingLink(personal.id), undefined);
  const handed = await storage.getBookingLink(teamLink.id);
  check('its team booking link passes to the team manager', handed?.userId, manager.id);
  check('and it is no longer in the rotation', handed?.teamMemberIds, [manager.id]);
  check('its connected calendar (OAuth tokens) is removed', await storage.getCalendarIntegration(integration.id), undefined);
  check('its login link is removed', await storage.getAutoLoginToken(token.id), undefined);
  check('its settings are removed', await storage.getSettings(leaving.id), undefined);
  check('another account with the same slug is untouched', (await storage.getBookingLink(others.id))?.userId, bystander.id);
  check('deleting a user who does not exist reports false', await storage.deleteUser(987654321), false);
}

async function deletionInPostgres(): Promise<void> {
  if (!process.env.DATABASE_URL) {
    console.log('deleting an account (Postgres)\n  skip  needs DATABASE_URL');
    return;
  }
  console.log('deleting an account (Postgres)');

  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  const scratch = `account_cleanup_test_${stamp}`;

  try {
    await client.query(`CREATE SCHEMA ${scratch}`);
    await client.query(`SET search_path TO ${scratch}`);
    await quiet(() => ensureSchema(client));

    const addUser = async (id: number, name: string, extra = '') => client.query(
      `INSERT INTO users (id, username, password, email, team_id, role) VALUES ($1, $2, 'x', $3, ${extra || 'NULL'}, $4)`,
      [id, name, `${name}@real-company.com`, name === 'manager' ? 'team_manager' : 'user']
    );
    const addLink = async (userId: number, slug: string, team?: number, members: number[] = []) => (await client.query(
      `INSERT INTO booking_links (user_id, slug, title, duration, is_team_booking, team_id, team_member_ids)
       VALUES ($1, $2, $2, 30, $3, $4, $5::jsonb) RETURNING id`,
      [userId, slug, team != null, team ?? null, JSON.stringify(members)]
    )).rows[0].id as number;
    const links = async () => (await client.query('SELECT slug, user_id FROM booking_links ORDER BY id')).rows;

    /* --- orphans already in the database: the production state --- */

    await addUser(25, 'cwilliams');
    await addLink(10, 'adsfa');            // owner 10 was deleted
    await addLink(12, 'virtual-coffee');   // owner 12 was deleted
    const kept = await addLink(25, 'strategy-call');
    await client.query(
      `INSERT INTO bookings (booking_link_id, name, email, start_time, end_time) VALUES ($1, 'Guest', 'guest@x.com', now(), now())`,
      [kept]
    );

    const orphans = await cleanupOrphanedBookingLinks(client);
    check('links whose owner no longer exists are removed',
      orphans.deleted.map(l => [l.slug, l.formerOwner]), [['adsfa', 10], ['virtual-coffee', 12]]);
    check('a live account\'s link is left alone', await links(), [{ slug: 'strategy-call', user_id: 25 }]);
    check('running it again finds nothing', (await cleanupOrphanedBookingLinks(client)).deleted, []);

    /* --- deleting an account from now on --- */

    await addUser(40, 'leaving', '7');
    await addUser(41, 'manager', '7');
    await addUser(42, 'colleague', '7');
    await addLink(40, 'intro-call');
    await addLink(40, 'team-intro', 7, [40, 41, 42]);
    await addLink(41, 'office-hours', 7, [40, 41]);
    await client.query(`INSERT INTO calendar_integrations (user_id, type, access_token, refresh_token) VALUES (40, 'google', 'a', 'r'), (41, 'google', 'a', 'r')`);
    await client.query(`INSERT INTO auto_login_tokens (token, user_id, created_by_user_id) VALUES ('t40', 40, 25), ('t41', 41, 25)`);
    await client.query(`INSERT INTO settings (user_id) VALUES (40), (41)`);
    await client.query(`INSERT INTO events (user_id, title, start_time, end_time) VALUES (40, 'Private', now(), now())`);
    const booking = await client.query(
      `INSERT INTO bookings (booking_link_id, name, email, start_time, end_time)
       SELECT id, 'Guest', 'guest@x.com', now(), now() FROM booking_links WHERE slug = 'intro-call' RETURNING id`
    );

    await client.query('BEGIN');
    const result = await deleteUserAndData(client, 40);
    await client.query('COMMIT');

    check('the user row is deleted', [result.userDeleted, (await client.query('SELECT 1 FROM users WHERE id = 40')).rows.length], [true, 0]);
    check('the personal link is deleted and the team link handed to the manager', await links(), [
      { slug: 'strategy-call', user_id: 25 },
      { slug: 'team-intro', user_id: 41 },
      { slug: 'office-hours', user_id: 41 },
    ]);
    check('the deleted user is out of every rotation',
      (await client.query(`SELECT slug, team_member_ids FROM booking_links WHERE team_id = 7 ORDER BY id`)).rows,
      [{ slug: 'team-intro', team_member_ids: [41, 42] }, { slug: 'office-hours', team_member_ids: [41] }]);
    check('credentials and private data go; other users keep theirs', [
      (await client.query('SELECT user_id FROM calendar_integrations')).rows.map(r => r.user_id),
      (await client.query('SELECT user_id FROM auto_login_tokens')).rows.map(r => r.user_id),
      (await client.query('SELECT user_id FROM settings')).rows.map(r => r.user_id),
      (await client.query('SELECT count(*)::int AS n FROM events WHERE user_id = 40')).rows[0].n,
    ], [[41], [41], [41], 0]);
    check('the record of a meeting that was booked is kept',
      (await client.query('SELECT 1 FROM bookings WHERE id = $1', [booking.rows[0].id])).rows.length, 1);
    check('nothing is left pointing at the deleted account',
      (await client.query('SELECT count(*)::int AS n FROM booking_links bl WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = bl.user_id)')).rows[0].n, 0);

    // A team link with nobody left to own it is removed rather than orphaned.
    await addUser(50, 'solo', '9');
    await addLink(50, 'solo-team', 9, [50]);
    await deleteUserAndData(client, 50);
    check('a team link with no remaining team member is removed',
      (await client.query(`SELECT 1 FROM booking_links WHERE slug = 'solo-team'`)).rows.length, 0);
    check('deleting a user who does not exist reports false', (await deleteUserAndData(client, 999)).userDeleted, false);
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.query(`DROP SCHEMA IF EXISTS ${scratch} CASCADE`).catch(() => {});
    await client.end();
  }
}

async function main(): Promise<void> {
  // Parts 1-3 create accounts and disable seed accounts through `storage`.
  // That has to be the in-memory store: with USE_POSTGRES=true or
  // NODE_ENV=production it would be the real database.
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('accountSecurityTest writes through the storage layer; run it without USE_POSTGRES=true / NODE_ENV=production.');
    process.exitCode = 2;
    return;
  }

  await seedAccounts();
  await autoLoginLinks();
  await deletionInMemory();
  await deletionInPostgres();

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
