/**
 * Links Clerk identities to rows in our `users` table.
 *
 * Clerk owns sign-in. We keep our own user row because every other table
 * (bookings, booking links, calendar connections, workflows, ...) keys on
 * users.id. `users.clerk_user_id` maps that row 1:1 to the Clerk user, and the
 * Clerk user's `external_id` holds users.id for the reverse lookup, so every
 * record reaches its Clerk user without rewriting a foreign key.
 *
 * Both the first authenticated request (authMiddleware) and the Clerk webhook
 * call `linkOrProvisionUser`, so whichever arrives first wins and the other is
 * a no-op. organization_id / team_id are never touched here (Phase 2 builds on
 * them).
 */
import { storage } from '../storage';
import { UserRole, SubscriptionPlan, SubscriptionStatus, type User } from '@shared/schema';
import { StripeService, STRIPE_PRICES } from '../services/stripe';

import { SUPER_ADMIN_ROLE, isSuperAdmin } from './roles';
export { SUPER_ADMIN_ROLE, isSuperAdmin };

/** What we need from a Clerk user, normalised from the webhook JSON or the Backend API object. */
export interface ClerkIdentity {
  clerkUserId: string;
  /** Primary email address, lowercased. */
  email: string | null;
  /** True only when Clerk has verified the primary email. Required to link by email. */
  emailVerified: boolean;
  firstName: string | null;
  lastName: string | null;
  username: string | null;
  imageUrl: string | null;
  /** Our users.id, written by the migration script. */
  externalId: string | null;
  publicMetadata: Record<string, unknown>;
}

export type LinkOutcome =
  | { status: 'linked'; user: User; via: 'clerk_id' | 'external_id' | 'email' | 'created' | 'relinked_deactivated' }
  | { status: 'conflict'; reason: string };

/** Normalise the snake_case UserJSON that Clerk webhooks deliver. */
export function identityFromWebhookUser(data: any): ClerkIdentity {
  const primary = (data.email_addresses || []).find((e: any) => e.id === data.primary_email_address_id);
  return {
    clerkUserId: data.id,
    email: primary?.email_address ? String(primary.email_address).toLowerCase() : null,
    emailVerified: primary?.verification?.status === 'verified',
    firstName: data.first_name ?? null,
    lastName: data.last_name ?? null,
    username: data.username ?? null,
    imageUrl: data.has_image ? data.image_url ?? null : null,
    externalId: data.external_id ?? null,
    publicMetadata: data.public_metadata ?? {},
  };
}

/** Normalise the camelCase User object returned by the Clerk Backend API (clerkClient.users.getUser). */
export function identityFromBackendUser(u: any): ClerkIdentity {
  const primary = (u.emailAddresses || []).find((e: any) => e.id === u.primaryEmailAddressId);
  return {
    clerkUserId: u.id,
    email: primary?.emailAddress ? String(primary.emailAddress).toLowerCase() : null,
    emailVerified: primary?.verification?.status === 'verified',
    firstName: u.firstName ?? null,
    lastName: u.lastName ?? null,
    username: u.username ?? null,
    imageUrl: u.hasImage ? u.imageUrl ?? null : null,
    externalId: u.externalId ?? null,
    publicMetadata: u.publicMetadata ?? {},
  };
}

/**
 * Fallback identity from the session token alone, for when the Backend API is
 * unreachable (no secret key in this environment, or a Clerk outage). The
 * session token carries `email` and `metadata` because the instance's session
 * claims include them. Clerk only issues a session after the sign-in identifier
 * is verified, and a primary email must be verified, so the claim's email is
 * treated as verified.
 */
export function identityFromSessionClaims(clerkUserId: string, claims: Record<string, any> | null | undefined): ClerkIdentity {
  // Session-token claims configured in the Clerk dashboard (Sessions →
  // Customize session token): email, metadata, username, first_name,
  // last_name, external_id. Clerk renders a missing value as "" or null.
  const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
  const email = text(claims?.email)?.toLowerCase() ?? null;
  return {
    clerkUserId,
    email,
    emailVerified: !!email,
    firstName: text(claims?.first_name),
    lastName: text(claims?.last_name),
    username: text(claims?.username),
    imageUrl: null,
    externalId: text(claims?.external_id),
    publicMetadata: (claims?.metadata && typeof claims.metadata === 'object') ? claims.metadata : {},
  };
}

/**
 * Find the user row for this Clerk identity, linking or creating one if needed.
 *
 * Order: clerk_user_id → external_id (set by the migration) → verified email
 * (case-insensitive) → create. A row already linked to a DIFFERENT live Clerk
 * user is never taken over; a deactivated one (its Clerk user was deleted) is
 * re-linked so a returning person gets their history back.
 */
export async function linkOrProvisionUser(identity: ClerkIdentity): Promise<LinkOutcome> {
  const byClerk = await storage.getUserByClerkId(identity.clerkUserId);
  if (byClerk) return { status: 'linked', user: byClerk, via: 'clerk_id' };

  if (identity.externalId && /^\d+$/.test(identity.externalId)) {
    const byExternal = await storage.getUser(Number(identity.externalId));
    if (byExternal) {
      if (byExternal.clerkUserId && byExternal.clerkUserId !== identity.clerkUserId) {
        return { status: 'conflict', reason: `users.id ${byExternal.id} is already linked to another Clerk user` };
      }
      const user = await attach(byExternal, identity);
      return { status: 'linked', user, via: 'external_id' };
    }
  }

  if (identity.email && identity.emailVerified) {
    const byEmail = await storage.getUserByEmailInsensitive(identity.email);
    if (byEmail) {
      if (byEmail.clerkUserId && byEmail.clerkUserId !== identity.clerkUserId) {
        if (!byEmail.deactivatedAt) {
          return { status: 'conflict', reason: `email already linked to another Clerk user (users.id ${byEmail.id})` };
        }
        const user = await attach(byEmail, identity, { reactivate: true });
        return { status: 'linked', user, via: 'relinked_deactivated' };
      }
      const user = await attach(byEmail, identity);
      return { status: 'linked', user, via: 'email' };
    }
  }

  if (!identity.email) {
    return { status: 'conflict', reason: 'Clerk user has no primary email address' };
  }
  if (!identity.emailVerified && await storage.getUserByEmailInsensitive(identity.email)) {
    // Never attach an unverified address to someone else's account, and don't
    // create a second row with the same email (users.email is unique).
    return { status: 'conflict', reason: 'unverified email matches an existing account' };
  }

  try {
    const user = await createUserFromClerk(identity);
    return { status: 'linked', user, via: 'created' };
  } catch (error: any) {
    // The webhook and the first request can race to create the same row; the
    // unique index on clerk_user_id makes the loser fail. Use the winner's row.
    const winner = await storage.getUserByClerkId(identity.clerkUserId);
    if (winner) return { status: 'linked', user: winner, via: 'clerk_id' };
    throw error;
  }
}

/** Link an existing row to the Clerk user. Only fills gaps; never overwrites profile data or company fields. */
async function attach(user: User, identity: ClerkIdentity, opts: { reactivate?: boolean } = {}): Promise<User> {
  const update: Partial<User> = { clerkUserId: identity.clerkUserId, emailVerified: true };
  if (opts.reactivate) update.deactivatedAt = null;
  if (!user.firstName && identity.firstName) update.firstName = identity.firstName;
  if (!user.lastName && identity.lastName) update.lastName = identity.lastName;
  if (!user.profilePicture && identity.imageUrl) update.profilePicture = identity.imageUrl;
  if (isSuperAdmin(identity.publicMetadata) && user.role !== UserRole.ADMIN) update.role = UserRole.ADMIN;
  if (user.role === UserRole.ADMIN && !isSuperAdmin(identity.publicMetadata)) {
    // A super-admin from before Clerk, signing in before the migration script
    // has run for them: carry the role into Clerk metadata (what the server
    // enforces). Verified ownership of the account's email got us here. Until
    // their session token refreshes (about a minute) they act as a normal user.
    try {
      const { setSuperAdmin } = await import('./clerkAdmin');
      await setSuperAdmin(identity.clerkUserId, true);
      console.log(`[clerk] carried super-admin for users.id ${user.id} into Clerk metadata`);
    } catch (error) {
      console.error(`[clerk] could not carry super-admin for users.id ${user.id} into Clerk; run the migration script:`, (error as Error).message);
    }
  }
  const updated = await storage.updateUser(user.id, update);
  console.log(`[clerk] linked users.id ${user.id} to ${identity.clerkUserId}${opts.reactivate ? ' (reactivated)' : ''}`);
  return updated ?? { ...user, ...update };
}

/** A username that is free in our table, derived from the Clerk username or the email local part. */
async function uniqueUsername(identity: ClerkIdentity): Promise<string> {
  const base = (identity.username || identity.email?.split('@')[0] || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, 40) || 'user';
  let candidate = base;
  for (let i = 2; await storage.getUserByUsername(candidate); i++) {
    candidate = `${base}${i}`;
  }
  return candidate;
}

/**
 * Create the row for a brand-new person who signed up through Clerk, with the
 * same 14-day individual trial the legacy /api/register gave them. Stripe is
 * skipped (as before) when STRIPE_SECRET_KEY is not set.
 */
async function createUserFromClerk(identity: ClerkIdentity): Promise<User> {
  const trialEndsAt = new Date();
  trialEndsAt.setDate(trialEndsAt.getDate() + 14);

  const user = await storage.createUser({
    username: await uniqueUsername(identity),
    password: null,
    clerkUserId: identity.clerkUserId,
    email: identity.email!,
    emailVerified: true,
    firstName: identity.firstName,
    lastName: identity.lastName,
    displayName: [identity.firstName, identity.lastName].filter(Boolean).join(' ') || null,
    profilePicture: identity.imageUrl,
    role: isSuperAdmin(identity.publicMetadata) ? UserRole.ADMIN : UserRole.USER,
    trialEndsAt,
  });
  console.log(`[clerk] created users.id ${user.id} for ${identity.clerkUserId}`);

  try {
    const fullName = user.displayName || user.username;
    const customer = await StripeService.createCustomer(fullName, user.email, {
      user_id: user.id.toString(),
      account_type: 'individual',
      clerk_user_id: identity.clerkUserId,
    });
    if (customer) {
      await storage.updateUser(user.id, { stripeCustomerId: customer.id });
      const subscription = await StripeService.createSubscription(customer.id, STRIPE_PRICES.INDIVIDUAL, 1, 14, {
        user_id: user.id.toString(),
      });
      if (subscription) {
        await storage.createSubscription({
          userId: user.id,
          stripeCustomerId: customer.id,
          stripeSubscriptionId: subscription.id,
          status: SubscriptionStatus.TRIALING,
          plan: SubscriptionPlan.INDIVIDUAL,
          quantity: 1,
          trialEndsAt,
          currentPeriodStart: new Date(),
          currentPeriodEnd: trialEndsAt,
          metadata: { createdFromRegistration: true, noCreditCardRequired: true, signedUpWithClerk: true },
        });
      }
    }
  } catch (error) {
    // The account itself is usable without billing; the trial can be fixed by an admin.
    console.error(`[clerk] Stripe trial setup failed for users.id ${user.id}:`, error);
  }

  return (await storage.getUser(user.id)) ?? user;
}

/**
 * Keep profile fields in step with Clerk (the source of truth for them now).
 * Never touches organization_id, team_id, role (except super-admin mirroring),
 * or anything calendar-related.
 */
export async function syncProfileFromClerk(user: User, identity: ClerkIdentity, opts: { mirrorSuperAdmin?: boolean } = { mirrorSuperAdmin: true }): Promise<User> {
  const update: Partial<User> = {};
  if (identity.email && identity.emailVerified && identity.email !== user.email.toLowerCase()) {
    const clash = await storage.getUserByEmailInsensitive(identity.email);
    if (!clash || clash.id === user.id) update.email = identity.email;
    else console.warn(`[clerk] not syncing email for users.id ${user.id}: ${identity.email} belongs to users.id ${clash.id}`);
  }
  if (identity.firstName !== null && identity.firstName !== user.firstName) update.firstName = identity.firstName;
  if (identity.lastName !== null && identity.lastName !== user.lastName) update.lastName = identity.lastName;
  if (identity.imageUrl && identity.imageUrl !== user.profilePicture) update.profilePicture = identity.imageUrl;
  const superAdmin = isSuperAdmin(identity.publicMetadata);
  if (superAdmin && user.role !== UserRole.ADMIN) update.role = UserRole.ADMIN;
  if (opts.mirrorSuperAdmin && !superAdmin && user.role === UserRole.ADMIN) {
    // Clerk metadata is the source of truth for super-admin. Demote the mirror
    // to a plain user; company roles are separate and unaffected.
    update.role = UserRole.USER;
  }
  if (Object.keys(update).length === 0) return user;
  const updated = await storage.updateUser(user.id, update);
  return updated ?? { ...user, ...update };
}

/**
 * The Clerk user was deleted. Soft-delete: keep the row and every booking
 * (other people's history depends on them), but
 *  - mark the account deactivated (authMiddleware refuses it; its public
 *    booking pages stop resolving; round-robin skips it), and
 *  - disconnect its calendar and meeting connections, erasing the stored
 *    OAuth tokens. We must not keep using a deleted person's calendar access.
 *    This cannot be undone: if the person returns, they reconnect.
 * clerk_user_id is kept so a re-delivered event finds the row again.
 */
export async function deactivateDeletedClerkUser(clerkUserId: string): Promise<{ userId: number; calendarsDisconnected: number } | null> {
  const user = await storage.getUserByClerkId(clerkUserId);
  if (!user) return null;
  if (!user.deactivatedAt) {
    await storage.updateUser(user.id, { deactivatedAt: new Date() });
  }

  const { revokeGoogleToken, revokeZoomToken } = await import('../utils/oauthUtils');
  const integrations = await storage.getCalendarIntegrations(user.id);
  let disconnected = 0;
  for (const integration of integrations) {
    if (!integration.accessToken && !integration.refreshToken && !integration.isConnected) continue;
    // Best-effort revoke at the provider; erasing our copy is what matters.
    const token = integration.refreshToken || integration.accessToken;
    if (token) {
      try {
        if (integration.type === 'google') await revokeGoogleToken(token);
        else if (integration.type === 'zoom') await revokeZoomToken(token);
      } catch (error) {
        console.warn(`[clerk] provider revoke failed for integration ${integration.id}:`, (error as Error).message);
      }
    }
    await storage.updateCalendarIntegration(integration.id, {
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      isConnected: false,
      status: 'disconnected',
      error: 'Account deleted',
    });
    disconnected++;
  }
  console.log(`[clerk] deactivated users.id ${user.id} (${clerkUserId}); disconnected ${disconnected} calendar connection(s)`);
  return { userId: user.id, calendarsDisconnected: disconnected };
}
