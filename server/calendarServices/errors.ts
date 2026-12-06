/**
 * Thrown when a calendar provider rejects our credentials in a way that only
 * the user can fix by reconnecting (revoked or expired refresh token, OAuth
 * client changed, no refresh token on file).
 *
 * Kept distinct from ordinary provider errors because the two need opposite
 * handling: a network blip should be retried quietly, while a dead grant will
 * never recover on its own and must be shown to the owner instead of being
 * retried forever behind a card that still says "Connected".
 */
export class CalendarAuthError extends Error {
  readonly isCalendarAuthError = true;

  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'CalendarAuthError';
  }
}

export function isCalendarAuthError(err: unknown): err is CalendarAuthError {
  return !!err && typeof err === 'object' && (err as any).isCalendarAuthError === true;
}

// OAuth error codes that mean the grant itself is dead, not that the request
// was malformed or the provider is having a bad minute.
const DEAD_GRANT_CODES = ['invalid_grant', 'invalid_client', 'unauthorized_client', 'deleted_client'];

/**
 * Best-effort classification of an error thrown by a provider SDK. Looks at the
 * OAuth error code and the HTTP status wherever the SDK happened to put them.
 */
export function looksLikeAuthFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as any;
  const data = e.response?.data;
  const code: unknown =
    (typeof data?.error === 'string' ? data.error : data?.error?.status) ?? e.code;
  const status: unknown = e.response?.status ?? e.status ?? (typeof e.code === 'number' ? e.code : undefined);
  const message = String(e.message || '');

  if (typeof code === 'string' && DEAD_GRANT_CODES.includes(code)) return true;
  if (DEAD_GRANT_CODES.some(c => message.includes(c))) return true;
  if (status === 401) return true;
  return false;
}

/** One line a user can act on, with no tokens or stack traces in it. */
export function describeProviderError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const e = err as any;
  const data = e.response?.data;
  const status = e.response?.status ?? e.status;
  const detail =
    data?.error_description ||
    data?.error?.message ||
    (typeof data?.error === 'string' ? data.error : undefined) ||
    e.message ||
    'Unknown error';
  return status ? `${detail} (HTTP ${status})` : String(detail);
}
