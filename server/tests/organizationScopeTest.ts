/**
 * Checks on organization scoping for the Admin > Enterprise settings
 * (server/utils/organizationScope.ts and the routes that use it).
 *
 * Pins the production fault - a platform admin who belongs to no organization
 * got 400 "No organization" from /api/domain-controls,
 * /api/custom-booking-domains and /api/data-retention - and the rules that
 * replace it: an admin names the organization, a company admin is held to
 * their own, and nobody reaches another organization's settings.
 *
 * Run with:  npx tsx server/tests/organizationScopeTest.ts
 * Uses the in-memory storage; needs no database.
 */
import express from 'express';
import type { AddressInfo } from 'net';
import {
  decideOrganizationScope, NO_ORGANIZATION, ORGANIZATION_REQUIRED,
} from '../utils/organizationScope';
import { chooseOrganization, withOrganization } from '../../client/src/lib/enterpriseScope';

delete process.env.USE_POSTGRES;
process.env.NODE_ENV = 'test';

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
  /* ------------------------------------------------------- the decision --- */

  say('which organization a request is about');

  const admin = { role: 'admin', organizationId: null };
  const adminInOrg = { role: 'admin', organizationId: 3 };
  const companyAdmin = { role: 'company_admin', organizationId: 3 };

  check('platform admin with no organization, naming none: told to choose',
    decideOrganizationScope(admin), {
      ok: false, status: 400,
      body: {
        message: 'Choose an organization to manage these settings. Your administrator account is not attached to one.',
        code: ORGANIZATION_REQUIRED,
      },
    });
  check('platform admin naming an organization manages it',
    decideOrganizationScope(admin, '3'), { ok: true, organizationId: 3 });
  check('platform admin in an organization defaults to it',
    decideOrganizationScope(adminInOrg), { ok: true, organizationId: 3 });
  check('and may name another',
    decideOrganizationScope(adminInOrg, 5), { ok: true, organizationId: 5 });
  check('a malformed organization id is refused',
    decideOrganizationScope(admin, 'abc'), { ok: false, status: 400, body: { message: 'Invalid organization' } });

  check('company admin manages their own organization',
    decideOrganizationScope(companyAdmin), { ok: true, organizationId: 3 });
  check('company admin cannot name another organization',
    decideOrganizationScope(companyAdmin, 5),
    { ok: false, status: 403, body: { message: 'You can only manage your own organization' } });
  const orphan = decideOrganizationScope({ role: 'company_admin', organizationId: null });
  check('company admin with no organization gets a message that says so',
    orphan.ok ? null : [orphan.status, orphan.body.code], [400, NO_ORGANIZATION]);

  check('an ordinary user is refused',
    decideOrganizationScope({ role: 'user', organizationId: 3 }),
    { ok: false, status: 403, body: { message: 'Insufficient permissions' } });
  check('nobody signed in',
    decideOrganizationScope(undefined), { ok: false, status: 401, body: { message: 'Unauthorized' } });

  /* -------------------------------------------- what the screen manages --- */

  say('which organization the Enterprise screen opens on');

  const orgs = [{ id: 3 }, { id: 5 }];
  check('the admin\'s own organization', chooseOrganization(5, orgs, null), 5);
  check('the one they picked', chooseOrganization(5, orgs, 3), 3);
  check('the only organization there is', chooseOrganization(null, [{ id: 3 }], null), 3);
  check('no organization of their own and several to choose from: ask', chooseOrganization(null, orgs, null), null);
  check('a pick that no longer exists is dropped', chooseOrganization(null, orgs, 99), null);
  check('no organizations at all', chooseOrganization(null, [], null), null);
  check('the organization is sent on the request',
    [withOrganization('/api/domain-controls', 3), withOrganization('/api/x?y=1', 3)],
    ['/api/domain-controls?organizationId=3', '/api/x?y=1&organizationId=3']);

  /* ---------------------------------------------------- over HTTP --- */

  console.log = () => {};
  const { storage } = await import('../storage');
  const { default: domainControlRoutes } = await import('../routes/domainControl');
  const { default: customBookingDomainRoutes } = await import('../routes/customBookingDomains');
  const { default: dataRetentionRoutes } = await import('../routes/dataRetention');
  const { default: scimRoutes } = await import('../routes/scimProvisioning');

  const stamp = Date.now();
  const acme = await storage.createOrganization({ name: `Acme ${stamp}` } as any);
  const globex = await storage.createOrganization({ name: `Globex ${stamp}` } as any);
  const makeUser = (name: string, role: string, organizationId: number | null) =>
    storage.createUser({
      username: `${name}${stamp}`, password: 'x', email: `${name}${stamp}@example.com`, role, organizationId,
    } as any);
  const platformAdmin = await makeUser('platform', 'admin', null);
  const acmeAdmin = await makeUser('acmeadmin', 'company_admin', acme.id);
  const globexAdmin = await makeUser('globexadmin', 'company_admin', globex.id);
  const member = await makeUser('member', 'user', acme.id);

  // Stands in for the session: the test names the signed-in user in a header.
  // With no header the request is anonymous, as it is without a cookie.
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const id = Number(req.headers['x-test-user']);
    (req as any).session = id ? { userId: id } : {};
    if (id) (req as any).userId = id;
    next();
  });
  const signedIn: express.RequestHandler = (req, res, next) =>
    (req as any).userId ? next() : res.status(401).json({ message: 'Unauthorized' });
  app.use('/api/domain-controls', signedIn, domainControlRoutes);
  app.use('/api/custom-booking-domains', signedIn, customBookingDomainRoutes);
  app.use('/api/data-retention', signedIn, dataRetentionRoutes);
  app.use('/api/scim/config', signedIn);   // as routes.ts mounts it
  app.use('/api/scim', scimRoutes);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const call = async (as: { id: number } | null, method: string, path: string, body?: unknown) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(as ? { 'x-test-user': String(as.id) } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => null) as any;
    return { status: res.status, body: json };
  };
  const statusOf = async (...args: Parameters<typeof call>) => (await call(...args)).status;

  try {
    console.log = say;
    say('platform admin who belongs to no organization (the production case)');
    console.log = () => {};

    for (const path of ['/api/domain-controls', '/api/custom-booking-domains', '/api/data-retention']) {
      const bare = await call(platformAdmin, 'GET', path);
      check(`${path} without an organization says to choose one`,
        [bare.status, bare.body?.code], [400, ORGANIZATION_REQUIRED]);
      const scoped = await call(platformAdmin, 'GET', `${path}?organizationId=${acme.id}`);
      check(`${path}?organizationId= returns that organization's (empty) list`,
        [scoped.status, scoped.body], [200, []]);
    }
    check('an organization that does not exist is "not found", not an empty list',
      await statusOf(platformAdmin, 'GET', '/api/domain-controls?organizationId=999999'), 404);

    const added = await call(platformAdmin, 'POST', `/api/domain-controls?organizationId=${acme.id}`, { domain: `acme${stamp}.com` });
    check('the admin can add a domain for the organization they picked',
      [added.status, added.body?.organizationId], [201, acme.id]);
    check('it is listed for that organization',
      (await call(platformAdmin, 'GET', `/api/domain-controls?organizationId=${acme.id}`)).body.map((d: any) => d.domain),
      [`acme${stamp}.com`]);
    check('and not for another',
      (await call(platformAdmin, 'GET', `/api/domain-controls?organizationId=${globex.id}`)).body, []);

    console.log = say;
    say('company admins are held to their own organization');
    console.log = () => {};

    check('their own list needs no organization named',
      (await call(acmeAdmin, 'GET', '/api/domain-controls')).body.map((d: any) => d.domain), [`acme${stamp}.com`]);
    check('naming another organization is refused',
      await statusOf(globexAdmin, 'GET', `/api/domain-controls?organizationId=${acme.id}`), 403);
    check('another organization\'s domain cannot be removed',
      await statusOf(globexAdmin, 'DELETE', `/api/domain-controls/${added.body.id}`), 404);
    check('an ordinary member is refused',
      await statusOf(member, 'GET', '/api/domain-controls'), 403);

    const bookingDomain = await call(acmeAdmin, 'POST', '/api/custom-booking-domains', { domain: `book.acme${stamp}.com` });
    check('a company admin adds a custom booking domain', bookingDomain.status, 201);
    check('another organization\'s admin cannot verify it',
      await statusOf(globexAdmin, 'POST', `/api/custom-booking-domains/${bookingDomain.body.id}/verify`), 404);
    check('or remove it',
      await statusOf(globexAdmin, 'DELETE', `/api/custom-booking-domains/${bookingDomain.body.id}`), 404);
    check('its own admin can',
      await statusOf(acmeAdmin, 'DELETE', `/api/custom-booking-domains/${bookingDomain.body.id}`), 200);

    const policy = await call(acmeAdmin, 'POST', '/api/data-retention', { entityType: 'audit_logs', retentionDays: 90 });
    check('a company admin adds a retention policy', policy.status, 201);
    check('an ordinary member cannot delete it',
      await statusOf(member, 'DELETE', `/api/data-retention/${policy.body.id}`), 403);
    check('another organization\'s admin cannot change it',
      await statusOf(globexAdmin, 'PUT', `/api/data-retention/${policy.body.id}`, { retentionDays: 1 }), 404);
    check('or delete it',
      await statusOf(globexAdmin, 'DELETE', `/api/data-retention/${policy.body.id}`), 404);
    check('it is untouched',
      (await call(acmeAdmin, 'GET', '/api/data-retention')).body.map((p: any) => p.retentionDays), [90]);
    check('the platform admin can delete it for the organization',
      await statusOf(platformAdmin, 'DELETE', `/api/data-retention/${policy.body.id}?organizationId=${acme.id}`), 200);

    console.log = say;
    say('SCIM configuration');
    console.log = () => {};

    check('creating a SCIM token needs a signed-in user',
      await statusOf(null, 'POST', '/api/scim/config', { organizationId: acme.id }), 401);
    check('reading the config needs a signed-in user',
      await statusOf(null, 'GET', `/api/scim/config/${acme.id}`), 401);
    check('an ordinary member cannot create one',
      await statusOf(member, 'POST', '/api/scim/config', { organizationId: acme.id }), 403);
    check('a company admin cannot create one for another organization',
      await statusOf(globexAdmin, 'POST', '/api/scim/config', { organizationId: acme.id }), 403);
    check('not configured yet reads as 404',
      await statusOf(platformAdmin, 'GET', `/api/scim/config/${acme.id}`), 404);

    const scim = await call(platformAdmin, 'POST', '/api/scim/config', { organizationId: acme.id });
    check('the platform admin enables SCIM for the organization they picked',
      [scim.status, scim.body?.organizationId, typeof scim.body?.bearerToken], [201, acme.id, 'string']);
    const masked = await call(acmeAdmin, 'GET', `/api/scim/config/${acme.id}`);
    check('afterwards the token is masked',
      [masked.status, masked.body?.bearerToken === `${scim.body.bearerToken.slice(0, 8)}...`], [200, true]);
    check('another organization\'s admin cannot disable it',
      await statusOf(globexAdmin, 'DELETE', `/api/scim/config/${scim.body.id}`), 404);
    check('nor can someone who is not signed in',
      await statusOf(null, 'DELETE', `/api/scim/config/${scim.body.id}`), 401);
    check('the platform admin can',
      await statusOf(platformAdmin, 'DELETE', `/api/scim/config/${scim.body.id}?organizationId=${acme.id}`), 200);
    check('the identity-provider endpoints still use the bearer token, not the session',
      await statusOf(platformAdmin, 'GET', '/api/scim/v2/Users'), 401);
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
