/**
 * Checks that API errors no longer carry internal text to the browser.
 *
 * The production fault: /api/contacts, /api/contacts/stats and
 * /api/user-bookings answered HTTP 500 with the database's own words
 * (`column "external_id" does not exist`). Handlers pass err.message straight
 * into the response in well over a hundred places, so this is enforced once,
 * in front of all of them (server/middleware/errorResponses.ts).
 *
 * Run with:  npx tsx server/tests/errorResponsesTest.ts
 */
import express from 'express';
import type { AddressInfo } from 'net';
import {
  GENERIC_ERROR_MESSAGE, finalErrorHandler, requestIdAndSafeErrors,
} from '../middleware/errorResponses';
import { apiErrorFrom } from '../../client/src/lib/queryClient';

let failures = 0;
const realConsoleError = console.error.bind(console);

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    realConsoleError(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

const DB_ERROR = 'column "external_id" does not exist';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function main(): Promise<void> {
  const app = express();
  app.use(requestIdAndSafeErrors);

  // The shape used by the handlers that leaked.
  app.get('/api/contacts', (_req, res) => {
    res.status(500).json({ message: 'Error fetching contacts', error: DB_ERROR });
  });
  // Handlers that put the raw text in `message` itself.
  app.get('/api/raw-message', (_req, res) => {
    res.status(500).json({ message: DB_ERROR });
  });
  app.get('/api/throws', () => {
    throw new Error(`select "id", "external_id" from "bookings" - ${DB_ERROR}`);
  });
  app.get('/api/async-throws', async (_req, _res, next) => {
    next(new Error(DB_ERROR));
  });
  app.get('/api/public-reason', (_req, res) => {
    res.locals.publicError = true;
    res.status(500).json({ message: 'Calendar sync failed: Google returned "rate limit exceeded"', error: 'stack...' });
  });
  app.get('/api/health', (_req, res) => {
    res.status(503).json({ status: 'not_ready', checks: { email: { healthy: false } } });
  });
  app.post('/api/settings', (_req, res) => {
    res.status(400).json({ message: 'Invalid settings data', error: 'duplicate key value violates unique constraint "settings_user_id_unique"' });
  });
  app.post('/api/validation', (_req, res) => {
    res.status(400).json({ message: 'Invalid settings data', error: 'Expected number, received string' });
  });
  app.get('/api/forbidden', (_req, res) => {
    res.status(403).json({ message: 'Forbidden: Insufficient permissions' });
  });
  app.get('/api/ok', (_req, res) => {
    res.json({ items: [1, 2, 3], error: null });
  });
  app.get('/api/list', (_req, res) => {
    res.json([{ id: 1 }]);
  });
  const HASH = '$2b$12$abcdefghijklmnopqrstuuJ8Qm7s0mYb1vO0V0m0m0m0m0m0m0m0m';
  app.get('/api/users', (_req, res) => {
    res.json([{ id: 1, username: 'admin', password: HASH, createdAt: new Date('2026-01-01T00:00:00Z') }]);
  });
  app.get('/api/users/1', (_req, res) => {
    res.json({ user: { id: 1, username: 'admin', password: HASH }, team: { members: [{ id: 2, password: HASH }] } });
  });
  app.post('/api/echo', (_req, res) => {
    res.json({ field: 'password', password: 'not-a-hash' });
  });
  app.use(finalErrorHandler);

  const server = app.listen(0);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // Capture what is written to the server log.
  const logged: string[] = [];
  const realError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args.map(a => (a instanceof Error ? a.stack : String(a))).join(' ')); };

  const call = async (path: string, init?: RequestInit) => {
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { status: res.status, id: res.headers.get('x-request-id') || '', body: JSON.parse(text), text };
  };

  try {
    console.log('server errors');

    const contacts = await call('/api/contacts');
    check('status is still 500', contacts.status, 500);
    check('the body is a generic message and a request id', Object.keys(contacts.body).sort(), ['message', 'requestId']);
    check('the message is generic', contacts.body.message, GENERIC_ERROR_MESSAGE);
    check('the request id is a UUID', UUID.test(contacts.body.requestId), true);
    check('and matches the X-Request-Id header', contacts.body.requestId, contacts.id);
    check('no database text reaches the client', contacts.text.includes('external_id'), false);

    const line = logged.find(l => l.includes(contacts.id)) || '';
    check('the real cause is logged server-side under that id',
      [line.includes('external_id'), line.includes('does not exist'), line.includes('GET /api/contacts'), line.includes('500')], [true, true, true, true]);

    const raw = await call('/api/raw-message');
    check('raw text in `message` is replaced too', [raw.body.message, raw.text.includes('external_id')], [GENERIC_ERROR_MESSAGE, false]);

    const thrown = await call('/api/throws');
    check('a thrown error is answered generically',
      [thrown.status, thrown.body.message, thrown.text.includes('external_id'), thrown.text.includes('stack')],
      [500, GENERIC_ERROR_MESSAGE, false, false]);
    check('and its stack is in the log', logged.some(l => l.includes(thrown.id) && l.includes('bookings')), true);

    const passed = await call('/api/async-throws');
    check('so is one passed to next()', [passed.status, passed.body.message, passed.body.requestId === passed.id],
      [500, GENERIC_ERROR_MESSAGE, true]);

    const reason = await call('/api/public-reason');
    check('a handler can keep a message it wrote for the user, and nothing else', reason.body,
      { message: 'Calendar sync failed: Google returned "rate limit exceeded"', requestId: reason.id });

    console.log('other responses');

    const health = await call('/api/health');
    check('a deliberate 503 keeps its body and gains the id', health.body,
      { status: 'not_ready', checks: { email: { healthy: false } }, requestId: health.id });

    const dup = await call('/api/settings', { method: 'POST' });
    check('database text is removed from a 4xx as well', dup.body, { message: 'Invalid settings data', requestId: dup.id });
    check('and logged', logged.some(l => l.includes(dup.id) && l.includes('duplicate key value')), true);

    const validation = await call('/api/validation', { method: 'POST' });
    check('an ordinary validation message is untouched', validation.body,
      { message: 'Invalid settings data', error: 'Expected number, received string' });

    check('a 403 is untouched', (await call('/api/forbidden')).body, { message: 'Forbidden: Insufficient permissions' });
    check('a success is untouched', (await call('/api/ok')).body, { items: [1, 2, 3], error: null });
    check('a list is untouched', (await call('/api/list')).body, [{ id: 1 }]);

    const first = await call('/api/ok');
    const second = await call('/api/ok');
    check('every request gets its own id', [UUID.test(first.id), first.id !== second.id], [true, true]);

    const supplied = await call('/api/ok', { headers: { 'X-Request-Id': 'edge-proxy-1234567890' } });
    check('an id supplied by the proxy is kept', supplied.id, 'edge-proxy-1234567890');
    const hostile = await call('/api/ok', { headers: { 'X-Request-Id': '<script>alert(1)</script>' } });
    check('but not one that is not plainly an id', UUID.test(hostile.id), true);

    console.log('password hashes');

    check('a user list is returned without password hashes', (await call('/api/users')).body,
      [{ id: 1, username: 'admin', createdAt: '2026-01-01T00:00:00.000Z' }]);
    check('nested user rows too', (await call('/api/users/1')).body,
      { user: { id: 1, username: 'admin' }, team: { members: [{ id: 2 }] } });
    check('a field that merely is called password and is not a hash is left alone',
      (await call('/api/echo', { method: 'POST' })).body, { field: 'password', password: 'not-a-hash' });

    console.log('what the user sees');

    const err = apiErrorFrom(500, contacts.body);
    check('the message carries a short reference',
      err.message, `${GENERIC_ERROR_MESSAGE} (Reference: ${contacts.id.slice(0, 8)})`);
    check('and the full id is on the error', err.requestId, contacts.id);
    check('a client error is shown as written', apiErrorFrom(400, { message: 'Slug already in use' }).message, 'Slug already in use');
  } finally {
    console.error = realError;
    server.close();
  }

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(err => {
  console.error(err);
  process.exit(1);
});
