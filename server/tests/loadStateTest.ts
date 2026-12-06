/**
 * Checks on what a data screen shows (client/src/lib/loadState.ts).
 *
 * Pins the production fault: with /api/contacts, /api/user-bookings and
 * /api/analytics/overview all answering HTTP 500, Contacts rendered nothing,
 * Bookings said "No bookings yet" and Analytics said "No analytics data
 * available yet". A failed request must read as a failure; the empty state is
 * only for a request that succeeded and came back empty.
 *
 * Run with:  npx tsx server/tests/loadStateTest.ts
 */
import { loadState, describeLoadError, fetchJsonOrThrow } from '../../client/src/lib/loadState';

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

/** A stand-in for fetch that answers every request the same way. */
function respondWith(status: number, body: unknown, json = true): typeof fetch {
  return (async () =>
    new Response(json ? JSON.stringify(body) : String(body), {
      status,
      headers: { 'Content-Type': json ? 'application/json' : 'text/html' },
    })) as unknown as typeof fetch;
}

async function messageOf(run: () => Promise<unknown>): Promise<string | null> {
  try {
    await run();
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

async function main(): Promise<void> {
  console.log('which state a screen is in');

  check('still loading', loadState({ isLoading: true, isError: false, data: undefined }), 'loading');
  check('request failed', loadState({ isLoading: false, isError: true, data: undefined }), 'error');
  check('succeeded, nothing there', loadState({ isLoading: false, isError: false, data: [] }), 'empty');
  check('succeeded, with rows', loadState({ isLoading: false, isError: false, data: [{ id: 1 }] }), 'ready');
  check('a failure is never shown as empty, even with an empty list on hand',
    loadState({ isLoading: false, isError: true, data: [] }), 'error');
  check('a failed refresh does not pass off old rows as current',
    loadState({ isLoading: false, isError: true, data: [{ id: 1 }] }), 'error');
  check('an object counts as data unless the caller says otherwise',
    loadState({ isLoading: false, isError: false, data: { total: 0 } }), 'ready');
  check('the caller decides what empty means for an object',
    loadState({ isLoading: false, isError: false, data: { total: 0 }, isEmpty: d => d.total === 0 }), 'empty');

  console.log('the message shown for a failure');

  check('the server\'s message, with its reference',
    describeLoadError(new Error('Something went wrong on our side. Please try again. (Reference: 4f9a1c22)'), 'your contacts'),
    'Something went wrong on our side. Please try again. (Reference: 4f9a1c22)');
  check('a bare status line is replaced',
    describeLoadError(new Error('500: Internal Server Error'), 'your contacts'),
    "We couldn't load your contacts. Please try again.");
  check('no error object at all',
    describeLoadError(undefined, 'your bookings'), "We couldn't load your bookings. Please try again.");

  console.log('fetching');

  check('a 200 returns the rows',
    await fetchJsonOrThrow('/api/user-bookings', respondWith(200, [{ id: 7 }])), [{ id: 7 }]);
  check('a 200 with no rows returns the empty list',
    await fetchJsonOrThrow('/api/user-bookings', respondWith(200, [])), []);

  // What production returned for all three screens.
  const requestId = '4f9a1c22-0000-4000-8000-000000000000';
  check('a 500 throws (it used to become an empty list) and carries the reference',
    await messageOf(() => fetchJsonOrThrow('/api/user-bookings',
      respondWith(500, { message: 'Something went wrong on our side. Please try again.', requestId }))),
    'Something went wrong on our side. Please try again. (Reference: 4f9a1c22)');
  check('a 400 throws with the server\'s message and no reference',
    await messageOf(() => fetchJsonOrThrow('/api/domain-controls',
      respondWith(400, { message: 'Choose an organization to manage these settings.', requestId }))),
    'Choose an organization to manage these settings.');
  check('a failure that is not JSON still throws',
    await messageOf(() => fetchJsonOrThrow('/api/user-bookings', respondWith(502, '<html>Bad gateway</html>', false))),
    'Request failed (502)');

  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    console.log('\nall checks passed');
  }
}

main().catch(err => {
  console.error(err);
  process.exitCode = 1;
});
