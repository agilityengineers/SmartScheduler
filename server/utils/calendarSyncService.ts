import { storage } from '../storage';
import { pool } from '../db';
import { GoogleCalendarService } from '../calendarServices/googleCalendar';
import { OutlookCalendarService } from '../calendarServices/outlookCalendar';
import { ICalendarService } from '../calendarServices/iCalendarService';
import { ICloudService } from '../calendarServices/iCloudService';
import { isCalendarAuthError, describeProviderError } from '../calendarServices/errors';
import { markCalendarDisconnected, notifyCalendarSyncFailing } from './calendarDisconnectNotifier';
import type { CalendarIntegration } from '@shared/schema';

/**
 * Keeps the local mirror of external calendars fresh.
 *
 * Sync used to run only when somebody loaded an availability page, so a host's
 * calendar could be arbitrarily stale everywhere else in the app - including at
 * the moment a booking was actually committed. This adds a background poller
 * that refreshes connected integrations on an interval, plus an on-demand
 * refresh the booking path uses before its final conflict check.
 */

const usePostgres = () =>
  process.env.USE_POSTGRES === 'true' || process.env.NODE_ENV === 'production';

// How long an integration may go unsynced before the poller picks it up.
const DEFAULT_STALE_AFTER_MS = 10 * 60 * 1000;
// How many integrations one tick will sync. Keeps a large tenant from stalling
// the loop and bounds concurrent provider API calls.
const DEFAULT_BATCH_SIZE = 25;
// Providers with a real remote to pull from ('zapier' and 'zoom' have none).
export const SYNCABLE_TYPES = ['google', 'outlook', 'ical', 'icloud'] as const;

export type SyncableType = typeof SYNCABLE_TYPES[number];

export function isSyncableType(type: string): type is SyncableType {
  return (SYNCABLE_TYPES as readonly string[]).includes(type);
}

// Consecutive non-auth failures before the owner is emailed. One failure is
// usually a provider blip; three in a row (about half an hour at the poller's
// pace) is a calendar that has stopped syncing.
export const SYNC_FAILURE_ALERT_THRESHOLD = 3;

export type SyncStatus = 'ok' | 'error' | 'reauth_required';

export interface SyncResult {
  ok: boolean;
  status: SyncStatus;
  error?: string;
}

function getService(type: string, userId: number) {
  switch (type) {
    case 'google': return new GoogleCalendarService(userId);
    case 'outlook': return new OutlookCalendarService(userId);
    case 'ical': return new ICalendarService(userId);
    case 'icloud': return new ICloudService(userId);
    default: return null;
  }
}

export class CalendarSyncService {
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;

  // A booking page can ask for availability several times a second, and each
  // failed read lands in recordFailure. Count at most one failure per
  // integration per interval, so "three in a row" means a calendar that has
  // been unreadable for a while rather than one visitor during a blip.
  failureCountIntervalMs = 5 * 60 * 1000;
  private lastCountedFailure = new Map<number, number>();

  /**
   * Records a successful read of an integration: clears any earlier error so
   * the integration card goes back to healthy.
   */
  async recordSuccess(integrationId: number, opts: { synced?: boolean } = {}): Promise<void> {
    try {
      await storage.updateCalendarIntegration(integrationId, {
        status: 'ok',
        error: null,
        syncFailureCount: 0,
        lastSyncAttemptAt: new Date(),
        ...(opts.synced ? { lastSynced: new Date() } : {})
      });
    } catch (err) {
      console.error(`[calendarSync] Could not record sync success for integration ${integrationId}:`, err);
    }
  }

  /**
   * Records a failed read of an integration and alerts the owner.
   *
   * This is the piece that was missing: failures used to be logged and
   * swallowed, so a calendar could stop syncing for months while its card
   * still read "Connected".
   *
   *  - A dead grant (revoked/expired token, OAuth client changed) will never
   *    recover by itself: the integration is marked as needing a reconnect and
   *    the owner is emailed straight away.
   *  - Anything else may be transient: the error is recorded for the card, and
   *    the owner is emailed once it has failed SYNC_FAILURE_ALERT_THRESHOLD
   *    times in a row.
   */
  async recordFailure(integration: CalendarIntegration, err: unknown): Promise<SyncResult> {
    const authFailure = isCalendarAuthError(err);
    const message = isCalendarAuthError(err) ? err.message : describeProviderError(err);
    const status: SyncStatus = authFailure ? 'reauth_required' : 'error';

    try {
      // Re-read so concurrent failures count up from the stored value.
      const current = await storage.getCalendarIntegration(integration.id) || integration;
      const lastCounted = this.lastCountedFailure.get(integration.id) ?? 0;
      const counts = current.status !== 'error' || Date.now() - lastCounted >= this.failureCountIntervalMs;
      if (counts) this.lastCountedFailure.set(integration.id, Date.now());
      const failures = (current.syncFailureCount ?? 0) + (counts ? 1 : 0);

      await storage.updateCalendarIntegration(integration.id, {
        status,
        error: message,
        syncFailureCount: failures,
        lastSyncAttemptAt: new Date()
      });

      if (authFailure) {
        // Flips is_connected and emails the owner (once, on the transition).
        await markCalendarDisconnected(current, message);
      } else if (counts && failures === SYNC_FAILURE_ALERT_THRESHOLD) {
        await notifyCalendarSyncFailing(current, message, failures);
      }
    } catch (recordErr) {
      console.error(`[calendarSync] Could not record sync failure for integration ${integration.id}:`, recordErr);
    }

    return { ok: false, status, error: message };
  }

  /**
   * Syncs one integration and records the outcome on it. Never throws, because
   * one bad integration must not stop a batch.
   */
  async syncIntegrationDetailed(userId: number, integrationId: number, type: string): Promise<SyncResult> {
    const service = getService(type, userId);
    if (!service) return { ok: false, status: 'error', error: `Unsupported calendar type: ${type}` };

    const integration = await storage.getCalendarIntegration(integrationId);
    if (!integration || integration.userId !== userId) {
      return { ok: false, status: 'error', error: 'Calendar integration not found' };
    }
    if (!integration.isConnected) {
      return {
        ok: false,
        status: (integration.status as SyncStatus) === 'reauth_required' ? 'reauth_required' : 'error',
        error: integration.error || 'Calendar is not connected'
      };
    }

    try {
      // Check THIS integration. The no-argument isAuthenticated() looks at the
      // user's primary integration of that type, so a stale duplicate row used
      // to decide whether a different, healthy row was synced at all.
      if (!await service.isAuthenticated(integrationId)) {
        throw new Error('Calendar is not connected');
      }
      await service.syncEvents(integrationId);
      await this.recordSuccess(integrationId, { synced: true });
      return { ok: true, status: 'ok' };
    } catch (err) {
      console.error(
        `[calendarSync] Failed to sync integration ${integrationId} (${type}, user ${userId}):`,
        describeProviderError(err)
      );
      return this.recordFailure(integration, err);
    }
  }

  /** Boolean form of syncIntegrationDetailed, for batch callers. */
  async syncIntegration(userId: number, integrationId: number, type: string): Promise<boolean> {
    return (await this.syncIntegrationDetailed(userId, integrationId, type)).ok;
  }

  /**
   * Refreshes every connected calendar for one user, in parallel.
   *
   * Used on the request path (availability, and the booking conflict check), so
   * it always runs regardless of storage backend and swallows all errors -
   * stale availability data is better than a failed booking request.
   */
  async syncUserCalendars(userId: number): Promise<void> {
    try {
      const integrations = await storage.getCalendarIntegrations(userId);
      const syncable = integrations.filter(i => i.isConnected && isSyncableType(i.type));

      if (syncable.length === 0) return;

      await Promise.allSettled(
        syncable.map(i => this.syncIntegration(userId, i.id, i.type))
      );
    } catch (err) {
      console.error(`[calendarSync] Error syncing calendars for user ${userId}:`, err);
    }
  }

  /**
   * Claims and syncs a batch of stale integrations.
   *
   * The claim is an atomic UPDATE ... FOR UPDATE SKIP LOCKED that stamps
   * last_sync_attempt_at up front, so concurrent instances never pick the same
   * integration and a persistently failing one backs off to one attempt per
   * staleness window instead of being retried every tick.
   *
   * It deliberately does NOT touch last_synced. The claim used to stamp that
   * column, which made every integration look freshly synced every ten
   * minutes whether or not the sync behind it had worked.
   */
  private async syncStaleIntegrations(
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
    batchSize = DEFAULT_BATCH_SIZE
  ): Promise<void> {
    if (this.running) {
      console.log('[calendarSync] Previous tick still running; skipping this one');
      return;
    }
    this.running = true;

    try {
      const { rows } = await pool.query(
        `UPDATE calendar_integrations
            SET last_sync_attempt_at = now()
          WHERE id IN (
            SELECT id FROM calendar_integrations
             WHERE is_connected = true
               AND type = ANY($1::text[])
               AND (
                 GREATEST(last_sync_attempt_at, last_synced) IS NULL
                 OR GREATEST(last_sync_attempt_at, last_synced) < now() - ($2::int * interval '1 millisecond')
               )
             ORDER BY GREATEST(last_sync_attempt_at, last_synced) NULLS FIRST
             LIMIT $3
             FOR UPDATE SKIP LOCKED
          )
        RETURNING id, user_id, type`,
        [SYNCABLE_TYPES as unknown as string[], staleAfterMs, batchSize]
      );

      if (rows.length === 0) return;

      console.log(`[calendarSync] Syncing ${rows.length} stale integration(s)`);

      const results = await Promise.allSettled(
        rows.map(r => this.syncIntegration(r.user_id, r.id, r.type))
      );

      const succeeded = results.filter(r => r.status === 'fulfilled' && r.value).length;
      console.log(`[calendarSync] Tick complete - ${succeeded}/${rows.length} synced`);
    } catch (err) {
      console.error('[calendarSync] Poller tick failed:', err);
    } finally {
      this.running = false;
    }
  }

  /**
   * Starts the background poller. Safe to call once at boot; a no-op unless
   * running against Postgres, since the claim relies on SQL row locking.
   */
  startPoller(intervalMs = 5 * 60 * 1000): void {
    if (!usePostgres() || this.pollTimer) return;

    this.pollTimer = setInterval(() => {
      this.syncStaleIntegrations().catch(err =>
        console.error('[calendarSync] Poller error:', err)
      );
    }, intervalMs);
    this.pollTimer.unref();

    console.log(`✅ Calendar sync poller started (every ${Math.round(intervalMs / 1000)}s)`);
  }

  stopPoller(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }
}

export const calendarSyncService = new CalendarSyncService();
