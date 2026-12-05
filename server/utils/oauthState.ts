import crypto from 'crypto';
import type { Request } from 'express';

/**
 * CSRF protection for the OAuth connect flows (Google, Outlook, Zoom).
 *
 * The `state` we sent used to be the constant {"origin":"smart-scheduler.ai"}:
 * nothing tied a callback to the browser, or the account, that started it.
 * Anyone could therefore hand a logged-in user a callback URL carrying the
 * attacker's own authorization code and get the attacker's calendar attached to
 * the victim's account (or, for someone signed in to several accounts in turn,
 * have a consent finished in one account land on another).
 *
 * Now each connect attempt gets:
 *   - a random single-use nonce,
 *   - stored server-side in the session that started it, together with the
 *     user id, provider, origin domain and calendar name, and
 *   - signed (HMAC) with the user id and provider, so a state minted for one
 *     account or provider is not even well-formed for another.
 *
 * The callback must present a state that verifies, is still pending in this
 * session, and belongs to the user who is logged in now.
 */

export type OAuthProvider = 'google' | 'outlook' | 'zoom';

interface PendingOAuthState {
  provider: OAuthProvider;
  userId: number;
  name?: string;
  origin?: string;
  createdAt: number;
}

declare module 'express-session' {
  interface SessionData {
    oauthStates?: Record<string, PendingOAuthState>;
  }
}

// Long enough to read a consent screen and pick an account; short enough that a
// leaked URL is useless soon after.
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 5;

export class OAuthStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OAuthStateError';
  }
}

// Without SESSION_SECRET (local development only) fall back to a per-process
// key: states simply do not survive a restart.
const fallbackKey = crypto.randomBytes(32);

function signingKey(): Buffer {
  const secret = process.env.SESSION_SECRET;
  return secret
    ? crypto.createHash('sha256').update(`oauth-state:${secret}`).digest()
    : fallbackKey;
}

function sign(nonce: string, provider: OAuthProvider, userId: number): string {
  return crypto
    .createHmac('sha256', signingKey())
    .update(`${provider}:${userId}:${nonce}`)
    .digest('base64url');
}

function prune(states: Record<string, PendingOAuthState>): void {
  const now = Date.now();
  for (const [nonce, entry] of Object.entries(states)) {
    if (now - entry.createdAt > OAUTH_STATE_TTL_MS) delete states[nonce];
  }
  const live = Object.entries(states).sort((a, b) => b[1].createdAt - a[1].createdAt);
  for (const [nonce] of live.slice(MAX_PENDING_STATES)) delete states[nonce];
}

function saveSession(req: Request): Promise<void> {
  return new Promise((resolve, reject) => {
    req.session.save(err => (err ? reject(err) : resolve()));
  });
}

/**
 * Starts a connect attempt and returns the `state` value to send to the
 * provider. The session is saved before this resolves, so the record exists by
 * the time the browser is redirected away.
 */
export async function createOAuthState(
  req: Request,
  provider: OAuthProvider,
  context: { name?: string; origin?: string } = {}
): Promise<string> {
  const userId = req.session?.userId;
  if (!userId) {
    throw new OAuthStateError('You must be logged in to connect an integration.');
  }

  const nonce = crypto.randomBytes(32).toString('base64url');
  const states = req.session.oauthStates || {};
  states[nonce] = { provider, userId, name: context.name, origin: context.origin, createdAt: Date.now() };
  prune(states);
  req.session.oauthStates = states;
  await saveSession(req);

  return `${nonce}.${sign(nonce, provider, userId)}`;
}

/**
 * Verifies and spends the `state` a provider sent back. Throws OAuthStateError
 * when it is missing, forged, expired, already used, or was issued to a
 * different account than the one logged in now.
 */
export async function consumeOAuthState(
  req: Request,
  provider: OAuthProvider,
  state: unknown
): Promise<{ name?: string; origin?: string }> {
  const userId = req.session?.userId;
  const retry = 'Please start the connection again from the Integrations page.';

  if (!userId) {
    throw new OAuthStateError(`Your session expired during the connection. Log in and try again.`);
  }
  if (typeof state !== 'string' || !state.includes('.')) {
    throw new OAuthStateError(`This connection request could not be verified. ${retry}`);
  }

  const separator = state.lastIndexOf('.');
  const nonce = state.slice(0, separator);
  const presented = Buffer.from(state.slice(separator + 1));
  const expected = Buffer.from(sign(nonce, provider, userId));

  if (presented.length !== expected.length || !crypto.timingSafeEqual(presented, expected)) {
    // Either tampered with, or minted for another account/provider.
    throw new OAuthStateError(
      `This connection request was not started by the account you are logged in to. ${retry}`
    );
  }

  const states = req.session.oauthStates || {};
  const entry = states[nonce];

  // Single use: spend it whether or not the remaining checks pass.
  if (entry) {
    delete states[nonce];
    req.session.oauthStates = states;
    await saveSession(req);
  }

  if (!entry) {
    throw new OAuthStateError(`This connection request was already used or did not start here. ${retry}`);
  }
  if (entry.provider !== provider || entry.userId !== userId) {
    throw new OAuthStateError(
      `This connection request was not started by the account you are logged in to. ${retry}`
    );
  }
  if (Date.now() - entry.createdAt > OAUTH_STATE_TTL_MS) {
    throw new OAuthStateError(`This connection request expired. ${retry}`);
  }

  return { name: entry.name, origin: entry.origin };
}
