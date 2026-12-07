/**
 * Checks on moving existing users into Clerk (server/auth/clerkMigration.ts).
 *
 * Run with:  npx tsx server/tests/clerkMigrationTest.ts
 *
 * In-memory store and a fake Clerk: no keys, no network. Covers the cases the
 * real run will meet: duplicates by case, usernames Clerk rejects, admins,
 * passwordless and unverified accounts, people who already signed up in
 * Clerk, re-runs, and that calendar connections are left exactly as they were.
 */
import { storage } from '../storage';
import { planMigration, migrateOne, toClerkUsername, toCsv, type ClerkUsersPort, type PlannedUser } from '../auth/clerkMigration';

let failures = 0;
function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) console.log(`  ok    ${name}`);
  else {
    failures++;
    console.error(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

const BCRYPT = '$2b$12$' + 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0'; // 53 chars after the cost

let seq = 0;
async function makeUser(fields: Record<string, any>) {
  seq++;
  return storage.createUser({
    username: `m${Date.now()}${seq}`,
    email: `m${Date.now()}${seq}@example.com`,
    password: BCRYPT,
    emailVerified: true,
    role: 'user',
    ...fields,
  } as any);
}

/** Fake Clerk: remembers users by email, can be told an email already exists. */
function fakeClerk(existing: Record<string, { id: string; externalId: string | null }> = {}) {
  const created: PlannedUser[] = [];
  const externalIdsSet: Array<[string, string]> = [];
  let n = 0;
  const port: ClerkUsersPort = {
    async createUser(p) {
      if (existing[p.email.toLowerCase()]) {
        throw { status: 422, errors: [{ code: 'form_identifier_exists', message: 'That email address is taken.' }] };
      }
      created.push(p);
      const id = `user_fake${++n}`;
      existing[p.email.toLowerCase()] = { id, externalId: String(p.userId) };
      return { id };
    },
    async findByEmail(email) {
      return existing[email.toLowerCase()] ?? null;
    },
    async setExternalId(clerkUserId, externalId) {
      externalIdsSet.push([clerkUserId, externalId]);
    },
  };
  return { port, created, externalIdsSet };
}

async function main(): Promise<void> {
  console.log('Clerk usernames');
  const taken = new Set<string>();
  check('dots become underscores', toClerkUsername('dr.nadine.richards', 1, taken), 'dr_nadine_richards');
  check('email-style username keeps the local part', toClerkUsername('pat@example.com', 2, taken), 'pat_2');
  check('too short gets the id', toClerkUsername('al', 3, taken), 'al_3');
  check('numeric-only gets a prefix', toClerkUsername('12345', 4, taken), '12345_4');
  check('collision gets a suffix', toClerkUsername('dr-nadine-richards', 5, new Set(['dr-nadine-richards'])), 'dr-nadine-richards_2');

  console.log('\nPlanning');
  const tag = Date.now();
  const normal = await makeUser({ username: `normal_${tag}`, email: `Normal.${tag}@Example.com` });
  const dupe = await makeUser({ username: `dupe_${tag}`, email: `normal.${tag}@example.com` });
  const admin = await makeUser({ username: `boss_${tag}`, email: `boss.${tag}@example.com`, role: 'admin' });
  const dotted = await makeUser({ username: `a.b`, email: `ab.${tag}@example.com` });
  const passwordless = await makeUser({ username: `scim_${tag}`, email: `scim.${tag}@example.com`, password: null, emailVerified: false });
  const plaintext = await makeUser({ username: `plain_${tag}`, email: `plain.${tag}@example.com`, password: 'hunter2' });
  const gone = await makeUser({ username: `gone_${tag}`, email: `gone.${tag}@example.com` });
  await storage.updateUser(gone.id, { deactivatedAt: new Date() } as any);
  const linked = await makeUser({ username: `linked_${tag}`, email: `linked.${tag}@example.com`, clerkUserId: `user_already_${tag}` });
  const noEmail = await makeUser({ username: `noemail_${tag}`, email: `not-an-email-${tag}` });
  const signedUpMeanwhile = await makeUser({ username: `early_${tag}`, email: `early.${tag}@example.com` });
  const stolen = await makeUser({ username: `victim_${tag}`, email: `victim.${tag}@example.com` });

  // A calendar connection that must survive untouched.
  const calendar = await storage.createCalendarIntegration({
    userId: normal.id, type: 'google', name: 'Work', accessToken: 'at-123', refreshToken: 'rt-456',
    expiresAt: new Date(Date.now() + 3600_000), calendarId: 'primary', isConnected: true, isPrimary: true,
  } as any);

  const ours = new Set([normal, dupe, admin, dotted, passwordless, plaintext, gone, linked, noEmail, signedUpMeanwhile, stolen].map((u) => u.id));
  const all = (await storage.getAllUsers()).filter((u) => ours.has(u.id));
  const plan = planMigration(all);
  const planned = (id: number) => plan.toMigrate.find((p) => p.userId === id);
  const skipped = (id: number) => plan.rows.find((r) => r.userId === id);

  check('normal user planned with its bcrypt hash', [planned(normal.id)?.passwordDigest === BCRYPT, planned(normal.id)?.emailStatus], [true, 'verified']);
  check('email case is preserved for Clerk', planned(normal.id)?.email, `Normal.${tag}@Example.com`);
  check('case-duplicate email is reported, oldest migrated', [skipped(dupe.id)?.outcome, skipped(dupe.id)?.detail.includes(`users.id ${normal.id}`)], ['failed', true]);
  check('platform admin becomes super_admin', planned(admin.id)?.superAdmin, true);
  check('invalid username is renamed with a note', [planned(dotted.id)?.clerkUsername, planned(dotted.id)?.warnings.length], [`a_b_${dotted.id}`, 1]);
  check('passwordless, unverified: no digest, reserved email', [planned(passwordless.id)?.passwordDigest, planned(passwordless.id)?.emailStatus], [null, 'reserved']);
  check('non-bcrypt password is not sent', planned(plaintext.id)?.passwordDigest, null);
  check('deleted user skipped', skipped(gone.id)?.outcome, 'skipped_deactivated');
  check('already linked skipped', skipped(linked.id)?.outcome, 'skipped_already_linked');
  check('missing email fails', skipped(noEmail.id)?.outcome, 'failed');

  console.log('\nLive run (fake Clerk)');
  const clerk = fakeClerk({
    [`early.${tag}@example.com`]: { id: `user_early_${tag}`, externalId: null },        // signed up in Clerk already
    [`victim.${tag}@example.com`]: { id: `user_other_${tag}`, externalId: '999999' },   // tied to another row
  });
  const results = new Map<number, string>();
  for (const p of plan.toMigrate) results.set(p.userId, (await migrateOne(p, clerk.port)).outcome);

  check('normal user created', results.get(normal.id), 'created');
  check('link written back', (await storage.getUser(normal.id))?.clerkUserId?.startsWith('user_fake'), true);
  check('existing Clerk user (no external_id) is linked, not duplicated', [results.get(signedUpMeanwhile.id), (await storage.getUser(signedUpMeanwhile.id))?.clerkUserId], ['linked_existing', `user_early_${tag}`]);
  check('…and gets external_id set', clerk.externalIdsSet, [[`user_early_${tag}`, String(signedUpMeanwhile.id)]]);
  check('Clerk user tied to another row is not taken', [results.get(stolen.id), (await storage.getUser(stolen.id))?.clerkUserId ?? null], ['failed', null]);
  check('super-admin flag sent to Clerk', clerk.created.find((p) => p.userId === admin.id)?.superAdmin, true);

  const after = (await storage.getCalendarIntegrations(normal.id))[0];
  check('calendar connection untouched (same row, owner, tokens)',
    [after?.id, after?.userId, after?.accessToken, after?.refreshToken, after?.isConnected],
    [calendar.id, normal.id, 'at-123', 'rt-456', true]);

  console.log('\nRe-run');
  const again = planMigration((await storage.getAllUsers()).filter((u) => ours.has(u.id)));
  const createdBefore = clerk.created.length;
  for (const p of again.toMigrate) await migrateOne(p, clerk.port);
  check('re-run creates nobody new', clerk.created.length, createdBefore);
  check('only the one that needs a person is still pending', again.toMigrate.map((p) => p.userId), [stolen.id]);

  console.log('\nReport');
  const csv = toCsv([{ userId: 1, email: 'a,b@example.com', oldUsername: 'x', clerkUsername: 'x', outcome: 'failed', clerkUserId: '', detail: 'said "no"' }]);
  check('CSV quotes commas and quotes', csv.split('\n')[1], '1,"a,b@example.com",x,x,failed,,"said ""no"""');

  console.log(failures === 0 ? '\nAll migration checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
