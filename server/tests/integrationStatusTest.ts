/**
 * Checks on what the Integrations page says about a calendar.
 *
 * The card used to have two states, "Connected" and "Not connected", decided
 * by a stored flag. A calendar whose sync had been dead for months therefore
 * looked identical to a healthy one. These pin the status, last-synced text
 * and error the card and the manage view now derive.
 *
 * Run with:  npx tsx server/tests/integrationStatusTest.ts
 */
import {
  cardStatus, describeLastSynced, integrationHealth, activeIntegrations, type IntegrationView,
} from '../../client/src/lib/integrationStatus';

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

const now = new Date('2026-12-06T18:00:00Z');
let nextId = 1;
const make = (overrides: Partial<IntegrationView>): IntegrationView => ({
  id: nextId++, userId: 25, type: 'google', name: 'Work', calendarId: 'me@example.com',
  isConnected: true, isPrimary: false, lastSynced: null, syncStatus: null, syncError: null,
  needsReconnect: false, error: null, status: null,
  ...overrides,
} as IntegrationView);

console.log('integration health');

check('connected and syncing', integrationHealth(make({ syncStatus: 'ok' })), 'healthy');
check('connected but sync is failing', integrationHealth(make({ syncStatus: 'error' })), 'failing');
check('grant revoked', integrationHealth(make({ isConnected: false, needsReconnect: true, syncStatus: 'reauth_required' })), 'reconnect');
check('disconnected on purpose', integrationHealth(make({ isConnected: false })), 'disconnected');

console.log('provider card');

check('nothing connected', cardStatus([], 'google'),
  { health: null, label: 'Not connected', lastSynced: null, error: null, count: 0 });

const healthy = make({ syncStatus: 'ok', lastSynced: '2026-12-06T17:54:00Z' });
check('a healthy calendar shows when it last synced', cardStatus([healthy], 'google'),
  { health: 'healthy', label: 'Connected', lastSynced: '2026-12-06T17:54:00.000Z', error: null, count: 1 });

// The production case: flagged connected, last synced over a year ago.
const dead = make({
  isConnected: false, needsReconnect: true, syncStatus: 'reauth_required',
  syncError: 'Google no longer accepts this connection. Reconnect the calendar.',
  lastSynced: '2025-11-07T12:00:00Z',
});
const deadCard = cardStatus([dead], 'google');
check('a dead grant is not shown as Connected', deadCard.label, 'Reconnect needed');
check('with the reason', deadCard.error, 'Google no longer accepts this connection. Reconnect the calendar.');
check('and the last time it really synced', describeLastSynced(deadCard.lastSynced, now), 'Last synced 13 months ago');

check('the worst calendar decides the card', cardStatus([healthy, dead], 'google').label, 'Reconnect needed');
check('a failing sync shows as failing',
  cardStatus([make({ syncStatus: 'error', syncError: 'Backend Error (HTTP 503)' })], 'google').label, 'Sync failing');
check('a deliberately disconnected calendar is not listed',
  activeIntegrations([make({ isConnected: false })], 'google').length, 0);
check('other providers do not leak into the card', cardStatus([healthy], 'outlook').health, null);
check('Zoom has no sync time to show',
  cardStatus([make({ type: 'zoom', lastSynced: '2026-12-06T17:00:00Z' })], 'zoom').lastSynced, null);

console.log('last synced text');

check('never', describeLastSynced(null, now), 'Never synced');
check('seconds ago', describeLastSynced('2026-12-06T17:59:40Z', now), 'Last synced just now');
check('one minute', describeLastSynced('2026-12-06T17:59:00Z', now), 'Last synced 1 minute ago');
check('minutes', describeLastSynced('2026-12-06T17:54:00Z', now), 'Last synced 6 minutes ago');
check('hours', describeLastSynced('2026-12-06T15:00:00Z', now), 'Last synced 3 hours ago');
check('days', describeLastSynced('2026-12-01T18:00:00Z', now), 'Last synced 5 days ago');

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exitCode = 1;
} else {
  console.log('\nall checks passed');
}
