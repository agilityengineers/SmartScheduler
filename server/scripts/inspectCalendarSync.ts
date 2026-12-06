/**
 * Show why a user's calendars are (or are not) syncing.
 *
 *   tsx server/scripts/inspectCalendarSync.ts cwilliams
 *   tsx server/scripts/inspectCalendarSync.ts cwilliams --probe
 *
 * Without --probe it is read-only: for each calendar integration it prints
 * whether it is connected, whether tokens are on file (never the tokens),
 * when it last synced, the recorded sync status and error, and the newest
 * mirrored event. That is enough to tell a dead grant from a stale duplicate
 * row from a sync that is simply not being scheduled.
 *
 * With --probe it also asks the provider for the next 7 days, exactly as the
 * booking page does, and prints how many busy blocks came back or the error
 * the provider returned. A probe may refresh and store a new access token, and
 * a failed probe is recorded on the integration (which is what would happen on
 * the next booking-page load anyway).
 *
 * Needs DATABASE_URL (loaded from .env by loadEnv). Always talks to Postgres.
 */
import '../loadEnv';

process.env.USE_POSTGRES = 'true';

async function main(): Promise<void> {
  const who = (process.argv[2] || '').trim();
  const probe = process.argv.includes('--probe');
  if (!who || who.startsWith('--')) {
    console.error('Usage: tsx server/scripts/inspectCalendarSync.ts <user id | username | email> [--probe]');
    process.exitCode = 2;
    return;
  }

  // Imported after USE_POSTGRES is set so the storage module picks Postgres.
  const { storage } = await import('../storage');
  const { GoogleCalendarService } = await import('../calendarServices/googleCalendar');
  const { calendarSyncService, isSyncableType } = await import('../utils/calendarSyncService');
  const { describeProviderError, isCalendarAuthError } = await import('../calendarServices/errors');

  const users = await storage.getAllUsers();
  const user = users.find(u =>
    String(u.id) === who || u.username === who || u.email?.toLowerCase() === who.toLowerCase());
  if (!user) {
    console.error(`No user matches "${who}".`);
    process.exitCode = 1;
    return;
  }

  console.log(`User ${user.id} (${user.username}), timezone ${user.timezone || 'not set'}`);

  const integrations = await storage.getCalendarIntegrations(user.id);
  if (integrations.length === 0) {
    console.log('No calendar integrations.');
    return;
  }

  const events = await storage.getEvents(user.id);
  const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : 'never');

  for (const integration of integrations) {
    const mine = events.filter(e => e.calendarIntegrationId === integration.id);
    const newest = mine.reduce<Date | null>((max, e) => {
      const start = new Date(e.startTime);
      return !max || start > max ? start : max;
    }, null);

    console.log(`\nIntegration ${integration.id}: ${integration.type} "${integration.name || ''}"`);
    console.log(`  calendar id        ${integration.calendarId || '(none)'}`);
    console.log(`  connected          ${!!integration.isConnected}${integration.isPrimary ? ' (primary)' : ''}`);
    console.log(`  access token       ${integration.accessToken ? 'on file' : 'MISSING'}`);
    console.log(`  refresh token      ${integration.refreshToken ? 'on file' : 'MISSING'}`);
    console.log(`  access expires     ${iso(integration.expiresAt)}`);
    console.log(`  last synced        ${iso(integration.lastSynced)}`);
    console.log(`  last attempt       ${iso(integration.lastSyncAttemptAt)}`);
    console.log(`  status             ${integration.status || '(none recorded)'}`);
    console.log(`  error              ${integration.error || '(none)'}`);
    console.log(`  failures in a row  ${integration.syncFailureCount ?? 0}`);
    console.log(`  mirrored events    ${mine.length}, newest starts ${iso(newest)}`);

    if (!probe) continue;
    if (!integration.isConnected || !isSyncableType(integration.type)) {
      console.log('  probe              skipped (not connected, or nothing to sync for this type)');
      continue;
    }

    const from = new Date();
    const to = new Date(from.getTime() + 7 * 24 * 60 * 60 * 1000);
    try {
      if (integration.type === 'google') {
        const busy = await new GoogleCalendarService(user.id).getBusyIntervals(integration.id, from, to);
        console.log(`  probe              OK - ${busy.length} busy block(s) in the next 7 days`);
        for (const block of busy.slice(0, 10)) {
          console.log(`                       ${block.start.toISOString()} to ${block.end.toISOString()}`);
        }
      } else {
        const result = await calendarSyncService.syncIntegrationDetailed(user.id, integration.id, integration.type);
        console.log(`  probe              ${result.ok ? 'OK - synced' : `FAILED - ${result.error}`}`);
      }
    } catch (err) {
      const kind = isCalendarAuthError(err) ? 'needs reconnect' : 'provider error';
      const reason = isCalendarAuthError(err) ? err.message : describeProviderError(err);
      console.log(`  probe              FAILED (${kind}) - ${reason}`);
      await calendarSyncService.recordFailure(integration, err);
    }
  }

  const google = integrations.filter(i => i.type === 'google');
  const primary = google.find(i => i.isPrimary);
  if (google.length > 1 && primary && !primary.isConnected && google.some(i => i.isConnected)) {
    console.log(
      `\nNote: the primary Google row (${primary.id}) is disconnected while another Google row is ` +
      `connected. Before this fix that combination stopped the connected row from ever syncing.`
    );
  }
}

main()
  .catch(err => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(process.exitCode ?? 0), 100));
