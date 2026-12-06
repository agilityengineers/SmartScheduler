import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';

/**
 * Keeps internal error text out of API responses.
 *
 * Route handlers across the app answer a failure with
 *   res.status(500).json({ message: '...', error: err.message })
 * and err.message is whatever the database driver or a provider said - which
 * is how `column "external_id" does not exist` reached the browser. Rather
 * than rely on every handler (there are hundreds) getting this right, this
 * sits in front of all of them:
 *
 *  - every request gets an id, returned as the X-Request-Id header;
 *  - a JSON body sent with status 500 is logged in full on the server,
 *    tagged with that id, and replaced by a generic message plus the id.
 *
 * Only 500 is rewritten. It is the status the catch-all handlers use, and the
 * only one that carries raw error text. Other 5xx statuses in this codebase
 * are chosen deliberately with a written message ("Payment processing is not
 * configured", the readiness probe's 503 report) and pass through; they are
 * still given the request id.
 *
 * Someone reporting a failure quotes the id; the log line with the same id
 * has the real cause.
 *
 * A handler that has composed a message meant for the user (for example the
 * reason a calendar provider gave for refusing a sync) opts in with
 * `res.locals.publicError = true`; its `message` is then kept, and everything
 * else is still dropped.
 */

declare global {
  namespace Express {
    interface Request {
      /** Unique id for this request; also sent as X-Request-Id. */
      requestId: string;
    }
  }
}

export const GENERIC_ERROR_MESSAGE = 'Something went wrong on our side. Please try again.';

/** Accept an id from a trusted proxy only if it is plainly an id. */
function incomingRequestId(req: Request): string | null {
  const header = req.headers['x-request-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return value && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : null;
}

function describe(body: unknown): string {
  try {
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return text.length > 4000 ? `${text.slice(0, 4000)}... (truncated)` : text;
  } catch {
    return '[unserialisable body]';
  }
}

/** The body the client receives for a server error. */
export function publicErrorBody(requestId: string, body: unknown, keepMessage: boolean): Record<string, unknown> {
  const original = body && typeof body === 'object' ? (body as Record<string, any>) : {};
  const ownMessage = typeof original.message === 'string' ? original.message : null;

  return {
    message: keepMessage && ownMessage ? ownMessage : GENERIC_ERROR_MESSAGE,
    requestId,
    // A machine-readable code is an enumeration the handler chose, not error
    // text; clients branch on it.
    ...(typeof original.code === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(original.code)
      ? { code: original.code }
      : {}),
  };
}

/**
 * Text that can only have come from the database driver. Some handlers answer
 * every failure - validation or not - with a 4xx and `error: err.message`, so
 * driver text can ride along on a client error too.
 */
const DATABASE_TEXT = new RegExp([
  'column ".*" (of relation ".*" )?does not exist',
  'relation ".*" does not exist',
  'violates (not-null|unique|foreign key|check) constraint',
  'duplicate key value',
  'syntax error at or near',
  'invalid input syntax for',
  'ECONNREFUSED|ETIMEDOUT|ENOTFOUND',
  'connection terminated|too many clients',
  '\\b(select|insert into|update|delete from)\\b.+\\b(from|values|set|where)\\b',
].join('|'), 'i');

export function looksLikeDatabaseText(value: unknown): boolean {
  return typeof value === 'string' && DATABASE_TEXT.test(value);
}

/** Drops driver text from a client-error body; returns null when there was none. */
export function withoutDatabaseText(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const original = body as Record<string, unknown>;
  const leaking = ['error', 'details', 'message'].filter(key => looksLikeDatabaseText(original[key]));
  if (leaking.length === 0) return null;

  const cleaned: Record<string, unknown> = { ...original };
  for (const key of leaking) {
    if (key === 'message') cleaned.message = 'The request could not be completed.';
    else delete cleaned[key];
  }
  return cleaned;
}

const BCRYPT_HASH = /^\$2[aby]\$\d{2}\$/;

/**
 * Removes password hashes from a response body. Several routes answer with
 * whole user rows (the admin user list among them), hash included. No client
 * reads the field, so it is dropped here for every route at once. Returns the
 * same object when there was nothing to remove.
 */
export function withoutPasswordHashes<T>(body: T, depth = 0): T {
  if (!body || typeof body !== 'object' || depth > 3) return body;

  if (Array.isArray(body)) {
    let changed = false;
    const items = body.map(item => {
      const cleaned = withoutPasswordHashes(item, depth + 1);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return (changed ? items : body) as T;
  }

  // Plain JSON objects only (not Dates, Buffers, ...).
  const proto = Object.getPrototypeOf(body);
  if (proto !== Object.prototype && proto !== null) return body;

  let copy: Record<string, unknown> | null = null;
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === 'password' && typeof value === 'string' && BCRYPT_HASH.test(value)) {
      copy ??= { ...(body as Record<string, unknown>) };
      delete copy.password;
    } else if (value && typeof value === 'object') {
      const cleaned = withoutPasswordHashes(value, depth + 1);
      if (cleaned !== value) {
        copy ??= { ...(body as Record<string, unknown>) };
        copy[key] = cleaned;
      }
    }
  }
  return (copy ?? body) as T;
}

export function requestIdAndSafeErrors(req: Request, res: Response, next: NextFunction): void {
  const requestId = incomingRequestId(req) ?? crypto.randomUUID();
  req.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);

  const sendJson = res.json.bind(res);
  res.json = function safeJson(body?: any) {
    if (res.statusCode > 500 && body && typeof body === 'object' && !Array.isArray(body) && body.requestId === undefined) {
      return sendJson({ ...body, requestId });
    }
    if (res.statusCode === 500) {
      // Full detail stays here, findable by the id the client was given.
      console.error(
        `[error ${requestId}] ${req.method} ${req.originalUrl.split('?')[0]} -> ${res.statusCode} ` +
        `user=${(req as any).userId ?? (req.session as any)?.userId ?? 'anonymous'} ${describe(body)}`
      );
      return sendJson(publicErrorBody(requestId, body, res.locals.publicError === true));
    }
    if (res.statusCode >= 400) {
      const cleaned = withoutDatabaseText(body);
      if (cleaned) {
        console.error(
          `[error ${requestId}] ${req.method} ${req.originalUrl.split('?')[0]} -> ${res.statusCode} ` +
          `(database text removed from response) ${describe(body)}`
        );
        return sendJson({ ...cleaned, requestId });
      }
    }
    return sendJson(withoutPasswordHashes(body));
  } as Response['json'];

  next();
}

/**
 * Last-resort handler for errors that were thrown rather than answered.
 * Client errors (4xx) raised deliberately by middleware keep their message;
 * anything else goes out through res.json above and is made generic there.
 */
export function finalErrorHandler(err: any, req: Request, res: Response, _next: NextFunction): void {
  const status = Number(err?.status || err?.statusCode) || 500;

  if (res.headersSent) return;

  if (status >= 400 && status < 500) {
    res.status(status).json({
      message: typeof err?.message === 'string' && err.expose !== false ? err.message : 'Request could not be processed',
      requestId: req.requestId,
    });
    return;
  }

  // Stack goes to the log only, in every environment.
  console.error(`[error ${req.requestId}] unhandled ${req.method} ${req.originalUrl?.split('?')[0]}`, err?.stack || err);
  res.status(status >= 500 && status < 600 ? status : 500).json({ message: err?.message });
}
