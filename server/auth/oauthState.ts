/**
 * Signed OAuth `state` for calendar/meeting connections (Google, Outlook, Zoom).
 *
 * The provider redirects the browser back to /api/integrations/{provider}/callback
 * after its consent screen. That callback used to identify the user by the
 * session cookie, which can expire while someone lingers on the consent
 * screen, and the old state was unsigned, so it proved nothing about who
 * started the flow.
 *
 * Now the state the provider round-trips is an HMAC-signed, 15-minute envelope
 * holding our users.id plus the provider's original state (calendar name,
 * origin domain). The callback trusts the envelope, not the cookie. Stored
 * calendar tokens are untouched by any of this.
 */
import crypto from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { getAuth } from '@clerk/express';
import { storage } from '../storage';

const TTL_MS = 15 * 60 * 1000;
const VERSION = 'v1';

function secret(): string {
  const value = process.env.OAUTH_STATE_SECRET || process.env.SESSION_SECRET;
  if (!value) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('OAUTH_STATE_SECRET (or SESSION_SECRET) is required to sign OAuth state');
    }
    return 'smart-scheduler-dev-oauth-state-secret';
  }
  return value;
}

function mac(payload: string): string {
  return crypto.createHmac('sha256', secret()).update(payload).digest('base64url');
}

interface StatePayload {
  /** users.id that started the connection */
  u: number;
  /** the provider's original state string (may be empty) */
  s: string;
  /** expiry, ms since epoch */
  e: number;
  /** nonce, so two states for the same user never repeat */
  n: string;
}

export function signOAuthState(userId: number, innerState: string, now = Date.now()): string {
  const payload: StatePayload = { u: userId, s: innerState, e: now + TTL_MS, n: crypto.randomBytes(8).toString('base64url') };
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${VERSION}.${body}.${mac(`${VERSION}.${body}`)}`;
}

export function verifyOAuthState(token: unknown, now = Date.now()): { userId: number; innerState: string } | null {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== VERSION) return null;
  const expected = Buffer.from(mac(`${parts[0]}.${parts[1]}`));
  const given = Buffer.from(parts[2]);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as StatePayload;
    if (!Number.isInteger(payload.u) || typeof payload.s !== 'string' || payload.e < now) return null;
    return { userId: payload.u, innerState: payload.s };
  } catch {
    return null;
  }
}

/** Replace the `state` query parameter of a provider authorize URL with a signed envelope. */
export function withSignedState(authUrl: string, userId: number): string {
  const url = new URL(authUrl);
  const inner = url.searchParams.get('state') ?? '';
  url.searchParams.set('state', signOAuthState(userId, inner));
  return url.toString();
}

/**
 * Runs before each provider callback. Verifies the signed state, sets the
 * request badge for the user who started the connection, and puts the
 * provider's original state back on req.query so the existing callback code
 * reads it unchanged.
 */
export async function oauthCallbackIdentity(req: Request, res: Response, next: NextFunction) {
  const provider = req.path.split('/')[3] || 'calendar';
  const verified = verifyOAuthState(req.query.state);
  if (!verified) {
    console.warn(`[OAuth] ${provider} callback with missing, expired or forged state`);
    return res.redirect(
      `/integrations?error=${provider}_auth_failed&reason=${encodeURIComponent(
        'The connection link expired or was not started from your account. Please connect again.'
      )}`
    );
  }

  // If the browser is also signed in to Clerk, it must be the same person who
  // started the flow. Stops a connection being finished into someone else's account.
  try {
    const auth = getAuth(req);
    if (auth?.userId) {
      const sessionUser = await storage.getUserByClerkId(auth.userId);
      if (sessionUser && sessionUser.id !== verified.userId) {
        console.warn(`[OAuth] ${provider} callback state user ${verified.userId} != signed-in user ${sessionUser.id}`);
        return res.redirect(`/integrations?error=${provider}_auth_failed&reason=${encodeURIComponent('This connection was started from a different account.')}`);
      }
    }
  } catch {
    // No Clerk auth on this request; the signed state alone identifies the user.
  }

  const user = await storage.getUser(verified.userId);
  if (!user || user.deactivatedAt) {
    return res.redirect(`/integrations?error=${provider}_auth_failed&reason=${encodeURIComponent('Account not found.')}`);
  }
  req.userId = user.id;
  // Super-admin is only ever granted from the Clerk session token; a callback
  // request doesn't need it.
  req.userRole = user.role === 'admin' ? 'user' : user.role;
  req.organizationId = user.organizationId;
  req.teamId = user.teamId;
  (req.query as Record<string, unknown>).state = verified.innerState;
  next();
}
