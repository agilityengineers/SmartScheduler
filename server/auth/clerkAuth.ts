/**
 * Clerk authentication for the Express API.
 *
 * Clerk replaces the old express-session login. `authMiddleware` keeps handing
 * routes the same "badge" as before (req.userId, req.userRole,
 * req.organizationId, req.teamId), so the hundreds of call sites that read it
 * don't change; only where the identity comes from does.
 *
 * Every /api route requires a Clerk session unless it is on PUBLIC_API_PREFIXES
 * (see `apiAuthGuard`). Phase 1 keeps company/team membership on our own users
 * row; Clerk Organizations arrive in Phase 2.
 */
import { clerkClient, clerkMiddleware, getAuth } from '@clerk/express';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { storage } from '../storage';
import { UserRole, type User } from '@shared/schema';
import {
  identityFromBackendUser,
  identityFromSessionClaims,
  isSuperAdmin,
  linkOrProvisionUser,
  type ClerkIdentity,
} from './clerkUserSync';

/**
 * /api paths reachable without signing in. Everything else under /api needs a
 * Clerk session. Prefix match on whole path segments.
 *
 * Keep this list short and explicit: anything added here is open to the internet.
 */
export const PUBLIC_API_PREFIXES: readonly string[] = [
  '/api/health',                // load balancer / uptime checks
  '/api/public',                // booking pages, polls, routing forms, booking payment
  '/api/webhooks',              // Clerk (Svix-signed), Smart-Scheduler and Zoom (HMAC-signed)
  '/api/stripe/webhook',        // Stripe-signed
  '/api/unsubscribe',           // signed unsubscribe tokens in emails
  '/api/scim/v2',               // SCIM, bearer-token auth (config endpoints are NOT public)
  '/api/timezones',             // used by public booking pages
  '/api/invitations',           // validate an invite before the person has an account
  '/api/auto-login',            // admin-issued one-time links → Clerk sign-in token
  '/api/auth-status',           // diagnostic; reports isAuthenticated: false when signed out
  // OAuth providers redirect the browser here. The signed `state` identifies
  // the user (server/auth/oauthState.ts), not the Clerk cookie.
  '/api/integrations/google/callback',
  '/api/integrations/outlook/callback',
  '/api/integrations/zoom/callback',
  // Retired password-login endpoints: they answer 410 Gone, not 401.
  '/api/login',
  '/api/logout',
  '/api/register',
  '/api/verify-email',
  '/api/reset-password',
];

export function isPublicApiPath(path: string): boolean {
  return PUBLIC_API_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix + '/'));
}

/** True when the keys Clerk's middleware needs are present. */
export function isClerkConfigured(): boolean {
  return !!(process.env.CLERK_PUBLISHABLE_KEY && process.env.CLERK_SECRET_KEY);
}

/**
 * The origins allowed to present a Clerk session token (the token's `azp`
 * claim). Mirrors the CORS allowlist, plus the Replit dev domain and any extra
 * parties in CLERK_AUTHORIZED_PARTIES (comma-separated), e.g. the Chrome
 * extension's chrome-extension://<id> origin.
 */
export function clerkAuthorizedParties(corsOrigins: string[]): string[] {
  const parties = new Set(corsOrigins);
  if (process.env.REPLIT_DEV_DOMAIN) parties.add(`https://${process.env.REPLIT_DEV_DOMAIN}`);
  for (const extra of (process.env.CLERK_AUTHORIZED_PARTIES || '').split(',')) {
    if (extra.trim()) parties.add(extra.trim());
  }
  return Array.from(parties);
}

/**
 * Clerk's request authentication, applied to /api only. Public booking pages
 * (HTML) never go through it, so an invitee is never redirected through a
 * Clerk handshake, even inside an embed iframe on a customer's site.
 *
 * Reads CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY from the environment. When
 * CLERK_JWT_KEY (the instance's public PEM key) is set, session tokens are
 * verified locally with no call to Clerk.
 */
export function createClerkMiddleware(corsOrigins: string[]): RequestHandler {
  if (!isClerkConfigured()) {
    console.error('❌ Clerk is not configured: set CLERK_PUBLISHABLE_KEY and CLERK_SECRET_KEY. Every protected /api route will answer 503.');
    return (req, res, next) => {
      if (isPublicApiPath(req.originalUrl.split('?')[0])) return next();
      res.status(503).json({ message: 'Authentication is not configured on this server' });
    };
  }
  return clerkMiddleware({
    authorizedParties: clerkAuthorizedParties(corsOrigins),
    jwtKey: process.env.CLERK_JWT_KEY || undefined,
  });
}

/**
 * Look up the full Clerk user for a first-time link. Falls back to the session
 * token's claims when the Backend API can't be reached (no usable secret key,
 * Clerk outage); the webhook fills in names afterwards.
 */
async function fetchIdentity(clerkUserId: string, claims: Record<string, any> | null | undefined): Promise<ClerkIdentity> {
  try {
    const user = await clerkClient.users.getUser(clerkUserId);
    return identityFromBackendUser(user);
  } catch (error) {
    console.warn(`[clerk] Backend API lookup failed for ${clerkUserId}; linking from session claims:`, (error as Error).message);
    return identityFromSessionClaims(clerkUserId, claims);
  }
}

/**
 * The role routes see. Super-admin comes ONLY from Clerk publicMetadata
 * (carried in the session token's `metadata` claim), which users cannot edit:
 * a users.role of 'admin' without it is treated as a plain user. Company and
 * team roles still come from our users row in Phase 1.
 */
export function effectiveRole(user: User, claims: Record<string, any> | null | undefined): string {
  const metadata = claims?.metadata && typeof claims.metadata === 'object' ? claims.metadata : {};
  if (isSuperAdmin(metadata)) return UserRole.ADMIN;
  if (user.role === UserRole.ADMIN) return UserRole.USER;
  return user.role;
}

type Resolution =
  | { ok: true; user: User; role: string }
  | { ok: false; status: number; message: string };

/** Map the Clerk session on this request to our users row. */
export async function resolveRequestUser(req: Request): Promise<Resolution> {
  let auth;
  try {
    auth = getAuth(req);
  } catch {
    return { ok: false, status: 401, message: 'Unauthorized: Please sign in' };
  }
  if (!auth?.userId) return { ok: false, status: 401, message: 'Unauthorized: Please sign in' };

  const claims = auth.sessionClaims as Record<string, any> | null;
  let user = await storage.getUserByClerkId(auth.userId);
  if (!user) {
    const outcome = await linkOrProvisionUser(await fetchIdentity(auth.userId, claims));
    if (outcome.status === 'conflict') {
      console.error(`[clerk] cannot link ${auth.userId}: ${outcome.reason}`);
      return { ok: false, status: 409, message: 'This sign-in is linked to a different account. Please contact support.' };
    }
    user = outcome.user;
  }

  if (user.deactivatedAt) {
    return { ok: false, status: 403, message: 'This account has been deactivated' };
  }

  const role = effectiveRole(user, claims);
  if (role === UserRole.ADMIN && user.role !== UserRole.ADMIN) {
    // Mirror the Clerk super-admin flag onto our row (used by reports/listings).
    storage.updateUser(user.id, { role: UserRole.ADMIN }).catch((e) =>
      console.error('[clerk] failed to mirror super-admin role:', e));
  }
  return { ok: true, user, role };
}

/**
 * Require a signed-in, linked, active user and set the request badge. Safe to
 * run twice on one request (the global guard and a route's own authMiddleware):
 * the second call is a no-op.
 */
export const authMiddleware: RequestHandler = async (req: Request, res: Response, next: NextFunction) => {
  if (req.userId) return next();
  try {
    const result = await resolveRequestUser(req);
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    req.userId = result.user.id;
    req.userRole = result.role;
    req.organizationId = result.user.organizationId;
    req.teamId = result.user.teamId;
    req.clerkUserId = result.user.clerkUserId ?? undefined;
    next();
  } catch (error) {
    console.error('[authMiddleware] Authentication error:', error);
    res.status(500).json({ message: 'Error authenticating user' });
  }
};

/**
 * Protect-by-default guard for everything under /api. Mount after the Clerk
 * middleware and before any route.
 */
export const apiAuthGuard: RequestHandler = (req, res, next) => {
  const path = req.originalUrl.split('?')[0];
  if (!path.startsWith('/api/') && path !== '/api') return next();
  if (isPublicApiPath(path)) return next();
  return authMiddleware(req, res, next);
};

declare global {
  namespace Express {
    interface Request {
      /** The Clerk user ID behind req.userId, when the request was authenticated by Clerk. */
      clerkUserId?: string;
    }
  }
}

/**
 * The Clerk Frontend API origin for a publishable key, e.g.
 * https://above-llama-3267.clerk.accounts.dev (development) or
 * https://clerk.smart-scheduler.ai (production). The key is
 * `pk_{test|live}_` + base64("<host>$"). Used for the production CSP, so the
 * policy follows the instance when the keys are swapped.
 */
export function clerkFrontendApiOrigin(publishableKey: string | undefined = process.env.CLERK_PUBLISHABLE_KEY): string | null {
  const match = /^pk_(test|live)_(.+)$/.exec(publishableKey || '');
  if (!match) return null;
  try {
    const host = Buffer.from(match[2], 'base64').toString('utf8').replace(/\$$/, '');
    return /^[a-z0-9.-]+$/i.test(host) ? `https://${host}` : null;
  } catch {
    return null;
  }
}

/**
 * CSP sources Clerk's browser SDK needs, per Clerk's CSP guide: its script and
 * API on the Frontend API host, Cloudflare Turnstile and Clerk Protect for bot
 * protection, and blob: workers. Profile images come from img.clerk.com (covered by https:).
 */
export function clerkCspSources() {
  const fapi = clerkFrontendApiOrigin();
  const turnstile = 'https://challenges.cloudflare.com';
  // Clerk's bot-protection script (found by loading sign-in under the
  // production policy; the CSP guide doesn't list it yet).
  const protect = 'https://cdn.protect.clerk.com';
  return {
    scriptSrc: [fapi, turnstile, protect].filter(Boolean) as string[],
    connectSrc: [fapi, 'https://clerk-telemetry.com'].filter(Boolean) as string[],
    frameSrc: [turnstile],
    workerSrc: ["'self'", 'blob:'],
  };
}
