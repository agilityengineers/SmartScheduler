/**
 * Access checks on the /api/stripe routes.
 *
 * Every Stripe route except the webhook used to run with no authentication and
 * no ownership check: anyone could read, cancel or re-point any customer's
 * billing by integer id. These checks pin:
 *
 *   1. no session -> 401 on every route but the webhook, which stays reachable
 *      (Stripe calls it with no session; its signature is its auth);
 *   2. one user acting on another's subscription / customer -> 403, and Stripe
 *      is never called;
 *   3. team- and org-level records follow the roles (TEAM_MANAGER of the team,
 *      COMPANY_ADMIN of the org), ADMIN may act on anything, and the owner's
 *      own calls still work.
 *
 * Run with:  npx tsx server/tests/stripeRoutesAuthTest.ts
 *
 * Self-contained: in-memory store, Stripe API calls stubbed, and the router is
 * mounted through the same mountStripeRoutes() the server uses. The stand-in
 * authenticator never rejects a request — it only attaches a user when the
 * x-test-user-id header names one — so every 401 below comes from the router's
 * own fail-closed guard, not from the stand-in.
 */
import express, { type Request, type Response, type NextFunction } from 'express';
import type { AddressInfo } from 'node:net';

// The router 503s every non-admin route when Stripe is off. A dummy key turns it
// on; no request below reaches the Stripe API because StripeService is stubbed.
// Set before the dynamic imports so services/stripe.ts sees it at load time.
process.env.STRIPE_SECRET_KEY ||= 'sk_test_dummy_for_access_checks';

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

async function main(): Promise<void> {
  if (process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production') {
    console.error('This test runs against the in-memory store; unset USE_POSTGRES / NODE_ENV.');
    process.exitCode = 2;
    return;
  }

  const { storage } = await import('../storage');
  const { StripeService } = await import('../services/stripe');
  const { mountStripeRoutes } = await import('../routes/stripe');
  const { UserRole, SubscriptionPlan, SubscriptionStatus } = await import('@shared/schema');

  /* ------------------------------------------------------------ Stripe stub --- */

  const stripeCalls: { method: string; args: unknown[] }[] = [];
  const stub = (method: string, result: (...args: any[]) => unknown) => {
    (StripeService as any)[method] = async (...args: unknown[]) => {
      stripeCalls.push({ method, args });
      return result(...args);
    };
  };
  let nextCustomer = 1;
  stub('createCustomer', () => ({ id: `cus_new_${nextCustomer++}` }));
  stub('createCheckoutSession', () => ({ id: 'cs_test', url: 'https://checkout.example/cs_test' }));
  stub('createBillingPortalSession', () => ({ url: 'https://billing.example/portal' }));
  stub('cancelSubscription', () => ({ id: 'sub_stub' }));
  stub('reactivateSubscription', () => ({ id: 'sub_stub' }));
  stub('getSubscription', () => ({ items: { data: [{ id: 'si_stub' }] } }));
  stub('updateSubscription', () => ({ id: 'sub_stub' }));
  stub('listProducts', () => []);
  stub('listPrices', () => []);
  const stripeCallsSince = (mark: number) => stripeCalls.slice(mark).map(c => c.method);

  /* ----------------------------------------------------------------- fixtures --- */

  const orgA = await storage.createOrganization({ name: 'Billing Org A' });
  const orgB = await storage.createOrganization({ name: 'Billing Org B', stripeCustomerId: 'cus_orgB' });
  const teamA = await storage.createTeam({ name: 'Billing Team A', organizationId: orgA.id, stripeCustomerId: 'cus_teamA' });
  const teamB = await storage.createTeam({ name: 'Billing Team B', organizationId: orgB.id, stripeCustomerId: 'cus_teamB' });

  const mkUser = (username: string, role: string, extra: Record<string, unknown> = {}) =>
    storage.createUser({ username, password: 'x', email: `${username}@example.com`, role, ...extra } as any);

  const alice = await mkUser('billing_alice', UserRole.USER, { stripeCustomerId: 'cus_alice' });
  const bob = await mkUser('billing_bob', UserRole.USER, { stripeCustomerId: 'cus_bob' });
  const carol = await mkUser('billing_carol', UserRole.USER); // no Stripe customer yet
  const managerA = await mkUser('billing_mgr_a', UserRole.TEAM_MANAGER, { teamId: teamA.id, organizationId: orgA.id });
  const companyAdminA = await mkUser('billing_cadmin_a', UserRole.COMPANY_ADMIN, { organizationId: orgA.id });
  const admin = await mkUser('billing_admin', UserRole.ADMIN);

  const mkSub = (owner: { userId?: number; teamId?: number; organizationId?: number }, customer: string) =>
    storage.createSubscription({
      stripeCustomerId: customer,
      stripeSubscriptionId: `sub_${customer}`,
      plan: SubscriptionPlan.INDIVIDUAL,
      status: SubscriptionStatus.ACTIVE,
      priceId: 'price_x',
      quantity: 1,
      userId: owner.userId ?? null,
      teamId: owner.teamId ?? null,
      organizationId: owner.organizationId ?? null,
    } as any);

  const aliceSub = await mkSub({ userId: alice.id }, 'cus_alice');
  const bobSub = await mkSub({ userId: bob.id }, 'cus_bob');
  const teamASub = await mkSub({ teamId: teamA.id }, 'cus_teamA');
  const teamBSub = await mkSub({ teamId: teamB.id }, 'cus_teamB');
  const orgBSub = await mkSub({ organizationId: orgB.id }, 'cus_orgB');

  /* ------------------------------------------------------------------- server --- */

  const app = express();
  app.use(express.json());
  const standInAuth = async (req: Request, _res: Response, next: NextFunction) => {
    const header = req.headers['x-test-user-id'];
    if (header) {
      const user = await storage.getUser(parseInt(String(header), 10));
      if (user) {
        req.userId = user.id;
        req.userRole = user.role;
        req.organizationId = user.organizationId;
        req.teamId = user.teamId;
      }
    }
    next();
  };
  mountStripeRoutes(app, standInAuth);

  const server = app.listen(0);
  await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/stripe`;

  const call = async (method: string, path: string, as?: { id: number } | null, body?: unknown) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (as) headers['x-test-user-id'] = String(as.id);
    const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    let json: any = null;
    try { json = await res.json(); } catch { /* empty body */ }
    return { status: res.status, body: json };
  };
  const status = async (method: string, path: string, as?: { id: number } | null, body?: unknown) =>
    (await call(method, path, as, body)).status;

  try {
    /* --------------------------------------------------------- unauthenticated --- */

    console.log('unauthenticated -> 401');
    const mark0 = stripeCalls.length;
    const anonymous: [string, string, unknown?][] = [
      ['GET', '/validate-config'],
      ['POST', '/customers', { name: 'x', email: 'x@example.com', userId: bob.id }],
      ['POST', '/subscriptions', { stripeCustomerId: 'cus_bob', priceId: 'p' }],
      ['POST', `/subscriptions/${bobSub.id}/cancel`, {}],
      ['POST', `/subscriptions/${bobSub.id}/reactivate`, {}],
      ['PATCH', `/subscriptions/${bobSub.id}/quantity`, { quantity: 5 }],
      ['GET', `/subscriptions/user/${bob.id}`],
      ['GET', `/subscriptions/team/${teamA.id}`],
      ['GET', `/subscriptions/organization/${orgB.id}`],
      ['POST', '/checkout', { stripeCustomerId: 'cus_bob', priceId: 'p', successUrl: 'u', cancelUrl: 'u' }],
      ['POST', '/billing-portal', { stripeCustomerId: 'cus_bob', returnUrl: 'u' }],
      ['POST', `/admin/free-access/${bob.id}`, {}],
      ['POST', `/admin/revoke-free-access/${bob.id}`, {}],
    ];
    for (const [method, path, body] of anonymous) {
      check(`${method} ${path}`, await status(method, path, null, body), 401);
    }
    check('no Stripe call was made', stripeCallsSince(mark0), []);
    check('bob\'s subscription is untouched', (await storage.getSubscription(bobSub.id))?.status, SubscriptionStatus.ACTIVE);
    check('bob is not granted free access', !!(await storage.getUser(bob.id))?.hasFreeAccess, false);

    console.log('webhook stays unauthenticated');
    // No signature -> 400 from the handler itself: it was reached without a session.
    check('POST /webhook without a session reaches the handler', await status('POST', '/webhook', null, {}), 400);

    /* ---------------------------------------------------------- cross-user (403) --- */

    console.log('one user acting on another -> 403');
    const mark1 = stripeCalls.length;
    check('read bob\'s subscription', await status('GET', `/subscriptions/user/${bob.id}`, alice), 403);
    check('read a non-existent user\'s subscription (no id probing)', await status('GET', '/subscriptions/user/999999', alice), 403);
    check('cancel bob\'s subscription', await status('POST', `/subscriptions/${bobSub.id}/cancel`, alice, {}), 403);
    check('reactivate bob\'s subscription', await status('POST', `/subscriptions/${bobSub.id}/reactivate`, alice, {}), 403);
    check('change bob\'s quantity', await status('PATCH', `/subscriptions/${bobSub.id}/quantity`, alice, { quantity: 5 }), 403);
    check('read a team subscription', await status('GET', `/subscriptions/team/${teamA.id}`, alice), 403);
    check('read an org subscription', await status('GET', `/subscriptions/organization/${orgB.id}`, alice), 403);
    check('checkout on bob\'s customer', await status('POST', '/checkout', alice,
      { stripeCustomerId: 'cus_bob', priceId: 'p', successUrl: 'u', cancelUrl: 'u' }), 403);
    check('checkout naming bob as the target', await status('POST', '/checkout', alice,
      { userId: bob.id, priceId: 'p', successUrl: 'u', cancelUrl: 'u' }), 403);
    check('checkout naming a team the user does not manage', await status('POST', '/checkout', alice,
      { teamId: teamA.id, priceId: 'p', successUrl: 'u', cancelUrl: 'u' }), 403);
    check('billing portal for bob\'s customer', await status('POST', '/billing-portal', alice,
      { stripeCustomerId: 'cus_bob', returnUrl: 'u' }), 403);
    check('billing portal naming bob', await status('POST', '/billing-portal', alice,
      { userId: bob.id, returnUrl: 'u' }), 403);
    check('create a subscription directly (admin-only)', await status('POST', '/subscriptions', alice,
      { stripeCustomerId: 'cus_alice', priceId: 'p', userId: alice.id }), 403);
    check('validate-config (admin-only)', await status('GET', '/validate-config', alice), 403);
    check('grant free access (admin-only)', await status('POST', `/admin/free-access/${alice.id}`, alice, {}), 403);
    check('no Stripe call was made', stripeCallsSince(mark1), []);
    check('bob\'s subscription is untouched', (await storage.getSubscription(bobSub.id))?.status, SubscriptionStatus.ACTIVE);
    check('bob\'s quantity is untouched', (await storage.getSubscription(bobSub.id))?.quantity, 1);

    console.log('POST /customers ignores ids the caller does not own');
    const created = await call('POST', '/customers', carol, { name: 'Carol', email: 'carol@example.com', userId: bob.id });
    check('creates the customer for the caller instead', created.status, 201);
    check('bob\'s customer id is not overwritten', (await storage.getUser(bob.id))?.stripeCustomerId, 'cus_bob');
    check('the caller\'s own record gets the new customer', (await storage.getUser(carol.id))?.stripeCustomerId, created.body?.customerId);
    check('Stripe metadata names the caller, not bob',
      stripeCalls.filter(c => c.method === 'createCustomer').at(-1)?.args[2], { userId: String(carol.id) });
    const teamAttempt = await call('POST', '/customers', alice, { name: 'x', email: 'x@example.com', teamId: teamB.id });
    check('a team the caller cannot manage is ignored too', (await storage.getTeam(teamB.id))?.stripeCustomerId, 'cus_teamB');
    check('...and an existing customer is returned, not replaced', teamAttempt.body?.customerId, 'cus_alice');

    /* ------------------------------------------------------------ owners allowed --- */

    console.log('owners can still manage their own billing');
    check('read own subscription', (await call('GET', `/subscriptions/user/${alice.id}`, alice)).body?.id, aliceSub.id);
    const ownCheckout = await call('POST', '/checkout', alice,
      { stripeCustomerId: 'cus_alice', priceId: 'p', successUrl: 'u', cancelUrl: 'u', userId: alice.id });
    check('checkout for self', ownCheckout.status, 200);
    const checkoutArgs = stripeCalls.filter(c => c.method === 'createCheckoutSession').at(-1)?.args;
    check('...bills the stored customer', checkoutArgs?.[0], 'cus_alice');
    check('...with metadata from the authorized target', checkoutArgs?.[5], { userId: String(alice.id) });
    check('checkout for self without sending a customer id', await status('POST', '/checkout', alice,
      { priceId: 'p', successUrl: 'u', cancelUrl: 'u' }), 200);
    check('billing portal for self', await status('POST', '/billing-portal', alice, { returnUrl: 'u' }), 200);
    check('cancel own subscription', await status('POST', `/subscriptions/${aliceSub.id}/cancel`, alice, {}), 200);
    check('reactivate own subscription', await status('POST', `/subscriptions/${aliceSub.id}/reactivate`, alice, {}), 200);

    console.log('team and organization roles');
    check('team manager reads own team', await status('GET', `/subscriptions/team/${teamA.id}`, managerA), 200);
    check('team manager changes own team quantity', await status('PATCH', `/subscriptions/${teamASub.id}/quantity`, managerA, { quantity: 3 }), 200);
    check('team manager cannot read another team', await status('GET', `/subscriptions/team/${teamB.id}`, managerA), 403);
    check('team manager cannot cancel another team', await status('POST', `/subscriptions/${teamBSub.id}/cancel`, managerA, {}), 403);
    check('team manager cannot read the org', await status('GET', `/subscriptions/organization/${orgA.id}`, managerA), 403);
    check('company admin reads a team in their org', await status('GET', `/subscriptions/team/${teamA.id}`, companyAdminA), 200);
    check('company admin cannot read a team in another org', await status('GET', `/subscriptions/team/${teamB.id}`, companyAdminA), 403);
    check('company admin cannot read another org', await status('GET', `/subscriptions/organization/${orgB.id}`, companyAdminA), 403);
    check('company admin cannot cancel another org', await status('POST', `/subscriptions/${orgBSub.id}/cancel`, companyAdminA, {}), 403);
    check('company admin opens the portal for a team in their org', await status('POST', '/billing-portal', companyAdminA,
      { teamId: teamA.id, returnUrl: 'u' }), 200);

    console.log('ADMIN may act on anything');
    check('admin reads bob\'s subscription', await status('GET', `/subscriptions/user/${bob.id}`, admin), 200);
    check('admin reads another org', await status('GET', `/subscriptions/organization/${orgB.id}`, admin), 200);
    check('admin cancels bob\'s subscription', await status('POST', `/subscriptions/${bobSub.id}/cancel`, admin, {}), 200);
    check('admin runs validate-config', await status('GET', '/validate-config', admin), 200);
  } finally {
    server.close();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (err) => {
    console.error(err);
    process.exit(1);
  },
);
