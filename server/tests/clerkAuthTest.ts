/**
 * Checks on the Clerk integration (Phase 1): linking Clerk identities to our
 * users, the webhook's signature check and event handling, the super-admin
 * rule, the public /api allowlist, and signed OAuth state.
 *
 * Run with:  npx tsx server/tests/clerkAuthTest.ts
 *
 * Self-contained: the in-memory store, no HTTP server, no calls to Clerk.
 * Webhook signatures are produced locally with the same Svix scheme Clerk uses.
 */
import crypto from 'crypto';
import { storage } from '../storage';
import { UserRole } from '@shared/schema';
import { linkOrProvisionUser, identityFromWebhookUser, identityFromSessionClaims, deactivateDeletedClerkUser, syncProfileFromClerk, type ClerkIdentity } from '../auth/clerkUserSync';
import { effectiveRole, isPublicApiPath, clerkFrontendApiOrigin } from '../auth/clerkAuth';
import { signOAuthState, verifyOAuthState, withSignedState } from '../auth/oauthState';
import { handleClerkEvent, toWebRequest } from '../routes/clerkWebhook';
import { verifyWebhook } from '@clerk/backend/webhooks';
import { resolveUserByPath } from '../utils/pathUtils';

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

function identity(overrides: Partial<ClerkIdentity>): ClerkIdentity {
  return {
    clerkUserId: 'user_x', email: null, emailVerified: true, firstName: null, lastName: null,
    username: null, imageUrl: null, externalId: null, publicMetadata: {}, ...overrides,
  };
}

/** Sign a body the way Svix does for Clerk webhooks. */
function svixSign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const sig = crypto.createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64');
  return `v1,${sig}`;
}

async function main(): Promise<void> {
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('This test runs against the in-memory store; unset USE_POSTGRES / NODE_ENV.');
    process.exitCode = 2;
    return;
  }

  console.log('Linking Clerk identities to existing users');
  const legacy = await storage.createUser({
    username: 'clerklegacy', password: '$2b$10$hash', email: 'Legacy.Person@Example.com',
    firstName: 'Legacy', lastName: 'Person', organizationId: 42, teamId: 7, role: UserRole.COMPANY_ADMIN,
  });
  const byEmail = await linkOrProvisionUser(identity({ clerkUserId: 'user_legacy', email: 'legacy.person@example.com' }));
  check('existing user linked by case-insensitive verified email', byEmail.status === 'linked' && byEmail.via, 'email');
  const linked = await storage.getUser(legacy.id);
  check('clerk_user_id written', linked?.clerkUserId, 'user_legacy');
  check('company and team untouched', [linked?.organizationId, linked?.teamId, linked?.role], [42, 7, UserRole.COMPANY_ADMIN]);
  check('password hash kept until cutover', linked?.password, '$2b$10$hash');

  const again = await linkOrProvisionUser(identity({ clerkUserId: 'user_legacy', email: 'legacy.person@example.com' }));
  check('second link is a no-op by clerk id', again.status === 'linked' && again.via, 'clerk_id');

  const unverified = await storage.createUser({ username: 'unverifiedtarget', password: 'x', email: 'target@example.com' });
  const takeover = await linkOrProvisionUser(identity({ clerkUserId: 'user_attacker', email: 'target@example.com', emailVerified: false }));
  check('unverified email never links to an existing account', takeover.status, 'conflict');
  check('…and the account is left unlinked', (await storage.getUser(unverified.id))?.clerkUserId ?? null, null);

  const other = await linkOrProvisionUser(identity({ clerkUserId: 'user_other', email: 'legacy.person@example.com' }));
  check('email already linked to another live Clerk user is a conflict', other.status, 'conflict');

  const migrated = await storage.createUser({ username: 'migrated', password: 'x', email: 'old@example.com' });
  const byExternal = await linkOrProvisionUser(identity({ clerkUserId: 'user_mig', email: 'new@example.com', externalId: String(migrated.id) }));
  check('external_id (set by migration) links even if email changed', byExternal.status === 'linked' && byExternal.user.id, migrated.id);

  console.log('New sign-ups');
  const fresh = await linkOrProvisionUser(identity({ clerkUserId: 'user_new', email: 'brand.new@example.com', firstName: 'Brand', lastName: 'New', username: 'brandnew' }));
  check('unknown person gets a new row', fresh.status === 'linked' && fresh.via, 'created');
  if (fresh.status === 'linked') {
    check('new row has no password and a 14-day trial', [fresh.user.password, !!fresh.user.trialEndsAt], [null, true]);
    check('new row is a plain user with no company', [fresh.user.role, fresh.user.organizationId], [UserRole.USER, null]);
  }
  const clash = await linkOrProvisionUser(identity({ clerkUserId: 'user_new2', email: 'someone@example.com', username: 'brandnew' }));
  check('username collision gets a suffix', clash.status === 'linked' && clash.user.username, 'brandnew2');

  console.log('Super-admin comes only from Clerk publicMetadata');
  const admin = await storage.createUser({ username: 'dbadmin', password: 'x', email: 'dbadmin@example.com', role: UserRole.ADMIN });
  check('users.role admin without the Clerk claim is NOT admin', effectiveRole(admin, { metadata: {} }), UserRole.USER);
  check('Clerk metadata role=super_admin is admin', effectiveRole(admin, { metadata: { role: 'super_admin' } }), UserRole.ADMIN);
  check('user-editable fields cannot grant admin', effectiveRole(legacy, { unsafeMetadata: { role: 'super_admin' } } as any), UserRole.COMPANY_ADMIN);
  const promoted = await syncProfileFromClerk(admin, identity({ clerkUserId: 'user_dbadmin', publicMetadata: { role: 'super_admin' } }));
  check('webhook keeps the admin mirror when metadata says so', promoted.role, UserRole.ADMIN);
  const demoted = await syncProfileFromClerk(promoted, identity({ clerkUserId: 'user_dbadmin', publicMetadata: {} }));
  check('webhook demotes the mirror when metadata is removed', demoted.role, UserRole.USER);

  console.log('Webhook signature verification (Svix)');
  const secret = 'whsec_' + crypto.randomBytes(24).toString('base64');
  const body = JSON.stringify({ type: 'user.updated', data: { id: 'user_legacy' }, object: 'event' });
  const ts = Math.floor(Date.now() / 1000);
  const fakeReq = (sig: string, raw = body) => ({
    headers: { 'svix-id': 'msg_1', 'svix-timestamp': String(ts), 'svix-signature': sig, 'content-type': 'application/json' },
    rawBody: raw,
  }) as any;
  const good = await verifyWebhook(toWebRequest(fakeReq(svixSign(secret, 'msg_1', ts, body))), { signingSecret: secret }).then(() => true, () => false);
  check('valid signature accepted', good, true);
  const tampered = await verifyWebhook(toWebRequest(fakeReq(svixSign(secret, 'msg_1', ts, body), body.replace('user_legacy', 'user_evil'))), { signingSecret: secret }).then(() => true, () => false);
  check('tampered body rejected', tampered, false);
  const wrongKey = await verifyWebhook(toWebRequest(fakeReq(svixSign('whsec_' + crypto.randomBytes(24).toString('base64'), 'msg_1', ts, body))), { signingSecret: secret }).then(() => true, () => false);
  check('wrong signing secret rejected', wrongKey, false);

  console.log('Webhook events');
  const createdJson = {
    id: 'user_hook', primary_email_address_id: 'idn_1', first_name: 'Hook', last_name: 'Person', username: 'hookperson',
    email_addresses: [{ id: 'idn_1', email_address: 'hook@example.com', verification: { status: 'verified' } }],
    external_id: null, public_metadata: {}, has_image: false, image_url: '',
  };
  check('identity parsed from webhook JSON', identityFromWebhookUser(createdJson).email, 'hook@example.com');
  const r1 = await handleClerkEvent({ type: 'user.created', data: createdJson });
  const r2 = await handleClerkEvent({ type: 'user.created', data: createdJson });
  check('user.created creates once, re-delivery links', [r1.startsWith('created'), r2.startsWith('clerk_id')], [true, true]);
  await handleClerkEvent({ type: 'user.updated', data: { ...createdJson, first_name: 'Renamed' } });
  check('user.updated syncs name', (await storage.getUserByClerkId('user_hook'))?.firstName, 'Renamed');
  check('organization events acknowledged only (Phase 2)', await handleClerkEvent({ type: 'organization.created', data: { id: 'org_1' } }), 'acknowledged (phase 2)');

  console.log('Deleted user: soft delete');
  const hook = (await storage.getUserByClerkId('user_hook'))!;
  await storage.updateUser(hook.id, { firstName: 'Del', lastName: 'Eted' });
  const integration = await storage.createCalendarIntegration({ userId: hook.id, type: 'ical', name: 'Cal', accessToken: 'tok', refreshToken: 'ref', isConnected: true });
  const link = await storage.createBookingLink({ userId: hook.id, slug: 'strategy-call-del', title: 'Strategy', duration: 30 } as any);
  const deleted = await handleClerkEvent({ type: 'user.deleted', data: { id: 'user_hook', deleted: true } });
  check('user.deleted deactivates', deleted, `deactivated users.id ${hook.id}`);
  const afterDelete = await storage.getUser(hook.id);
  check('row kept, marked deactivated', [!!afterDelete, !!afterDelete?.deactivatedAt], [true, true]);
  const cal = await storage.getCalendarIntegration(integration.id);
  check('calendar tokens erased and disconnected', [cal?.accessToken, cal?.refreshToken, cal?.isConnected], [null, null, false]);
  check('booking link row kept', !!(await storage.getBookingLink(link.id)), true);
  check('bare-slug URL stops resolving', await storage.getBookingLinkBySlug('strategy-call-del'), undefined);
  check('user path stops resolving', await resolveUserByPath('del.eted'), undefined);
  check('re-delivered user.deleted is harmless', (await deactivateDeletedClerkUser('user_hook'))?.calendarsDisconnected, 0);

  const back = await linkOrProvisionUser(identity({ clerkUserId: 'user_hook_again', email: 'hook@example.com' }));
  check('returning person (new Clerk id, same email) gets their account back', back.status === 'linked' && [back.via, back.user.id, back.user.deactivatedAt], ['relinked_deactivated', hook.id, null]);

  console.log('Public /api allowlist');
  for (const p of ['/api/public/jane.doe/booking/intro', '/api/health/live', '/api/webhooks/clerk', '/api/stripe/webhook', '/api/integrations/google/callback', '/api/scim/v2/Users', '/api/timezones']) {
    check(`public: ${p}`, isPublicApiPath(p), true);
  }
  for (const p of ['/api/stripe/subscriptions/1/cancel', '/api/stripe/customers', '/api/sync', '/api/scim/config/1', '/api/users/current', '/api/publicx', '/api/integrations/google/auth', '/api/healthz']) {
    check(`protected: ${p}`, isPublicApiPath(p), false);
  }

  console.log('Signed OAuth state');
  const signed = signOAuthState(17, '{"name":"Work"}');
  check('round-trips user and inner state', verifyOAuthState(signed), { userId: 17, innerState: '{"name":"Work"}' });
  const [v, payload, mac] = signed.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url').toString()), u: 1 })).toString('base64url');
  check('changed user id rejected', verifyOAuthState(`${v}.${forged}.${mac}`), null);
  check('expired state rejected', verifyOAuthState(signOAuthState(17, '', Date.now() - 60 * 60 * 1000)), null);
  check('old unsigned JSON state rejected', verifyOAuthState('{"name":"Work"}'), null);
  const wrapped = new URL(withSignedState('https://accounts.google.com/o/oauth2/auth?client_id=c&state=%7B%22name%22%3A%22Work%22%7D', 9));
  check('authorize URL keeps the provider state inside the envelope', verifyOAuthState(wrapped.searchParams.get('state'))?.innerState, '{"name":"Work"}');

  console.log('\nSession-token claims (used when the Backend API is unreachable)');
  {
    const id = identityFromSessionClaims('user_claims', {
      email: 'Mixed@Example.COM', username: 'pat_lee', first_name: 'Pat', last_name: '',
      external_id: '42', metadata: { role: 'super_admin' },
    });
    check('email lowercased and treated as verified', [id.email, id.emailVerified], ['mixed@example.com', true]);
    check('username, names and external_id read from claims', [id.username, id.firstName, id.lastName, id.externalId], ['pat_lee', 'Pat', null, '42']);
    check('metadata passed through', id.publicMetadata, { role: 'super_admin' });
    const bare = identityFromSessionClaims('user_bare', { email: '', username: null });
    check('empty claims become nulls', [bare.email, bare.emailVerified, bare.username], [null, false, null]);
  }

  console.log('\nFrontend API origin for the production CSP');
  check('dev key decodes to its instance host',
    clerkFrontendApiOrigin('pk_test_' + Buffer.from('above-llama-3267.clerk.accounts.dev$').toString('base64')),
    'https://above-llama-3267.clerk.accounts.dev');
  check('live key decodes to the custom domain',
    clerkFrontendApiOrigin('pk_live_' + Buffer.from('clerk.smart-scheduler.ai$').toString('base64')),
    'https://clerk.smart-scheduler.ai');
  check('garbage key gives no origin', clerkFrontendApiOrigin('not-a-key'), null);

  console.log(failures === 0 ? '\nAll Clerk checks passed.' : `\n${failures} check(s) FAILED.`);
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
