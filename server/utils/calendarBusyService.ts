import type { Event } from '@shared/schema';
import { storage } from '../storage';
import { GoogleCalendarService } from '../calendarServices/googleCalendar';
import { calendarSyncService, isSyncableType } from './calendarSyncService';

/**
 * The single answer to "when is this person busy?" used by availability and by
 * the booking conflict check.
 *
 * Availability used to be computed from the local `events` table alone. That
 * table is a mirror of the user's external calendars, refreshed by a
 * best-effort sync whose failures were swallowed - so when sync died, booking
 * pages carried on offering slots from a mirror that was months out of date.
 *
 * Now:
 *   - Google calendars are read live for exactly the window being asked about.
 *     The mirror is not consulted for a calendar that answered live, so stale
 *     or phantom mirror rows can neither hide a busy slot nor block a free one.
 *   - Providers without a live read here (Outlook, iCal, iCloud) are synced
 *     first, then read from the mirror, as before.
 *   - A calendar that could not be read is reported in `unverified` and recorded
 *     on the integration (which is what the integration card and the owner
 *     alert are driven by). Its mirror rows are still honoured as a floor.
 *   - Events with no external calendar behind them (bookings and events created
 *     in SmartScheduler) always count.
 */

export interface UnverifiedCalendar {
  userId: number;
  integrationId: number;
  type: string;
  name: string | null;
  reason: string;
}

export interface BusyLookup {
  /** Busy blocks, shaped like events so existing overlap filters can use them. */
  events: Event[];
  /** Connected calendars whose current state could not be confirmed. */
  unverified: UnverifiedCalendar[];
}

/**
 * When true, a host whose calendar cannot be verified is treated as having no
 * availability at all, instead of falling back to the last mirrored copy.
 * Off by default: a provider outage would otherwise blank every booking page.
 */
export function calendarVerificationRequired(): boolean {
  return process.env.AVAILABILITY_REQUIRE_CALENDAR === 'true';
}

function busyEvent(userId: number, integrationId: number, type: string, start: Date, end: Date): Event {
  return {
    id: 0,
    userId,
    title: 'Busy',
    description: null,
    startTime: start,
    endTime: end,
    location: null,
    meetingUrl: null,
    isAllDay: false,
    externalId: null,
    calendarType: type,
    calendarIntegrationId: integrationId,
    attendees: [],
    reminders: [],
    timezone: 'UTC',
    recurrence: null,
    status: null,
    visibility: null
  };
}

async function lookupUser(userId: number, start: Date, end: Date): Promise<{
  live: Event[];
  liveIntegrationIds: Set<number>;
  unverified: UnverifiedCalendar[];
}> {
  const live: Event[] = [];
  const liveIntegrationIds = new Set<number>();
  const unverified: UnverifiedCalendar[] = [];

  const integrations = (await storage.getCalendarIntegrations(userId))
    .filter(i => isSyncableType(i.type));

  await Promise.all(integrations.map(async integration => {
    const flag = (reason: string) => unverified.push({
      userId, integrationId: integration.id, type: integration.type, name: integration.name, reason
    });

    if (!integration.isConnected) {
      // Disconnected on purpose is the user's call and is ignored. Disconnected
      // because the grant died is a calendar the user still expects us to
      // honour, so it is surfaced.
      if (integration.status === 'reauth_required') {
        flag(integration.error || 'Calendar needs to be reconnected');
      }
      return;
    }

    if (integration.type === 'google') {
      try {
        const intervals = await new GoogleCalendarService(userId)
          .getBusyIntervals(integration.id, start, end);
        for (const i of intervals) {
          live.push(busyEvent(userId, integration.id, 'google', i.start, i.end));
        }
        liveIntegrationIds.add(integration.id);
        // Only write when there is an error to clear; this runs on every
        // availability request.
        if (integration.status && integration.status !== 'ok') {
          await calendarSyncService.recordSuccess(integration.id);
        }
      } catch (err) {
        const result = await calendarSyncService.recordFailure(integration, err);
        flag(result.error || 'Could not read Google Calendar');
      }
      return;
    }

    const result = await calendarSyncService.syncIntegrationDetailed(userId, integration.id, integration.type);
    if (!result.ok) flag(result.error || `Could not sync ${integration.type} calendar`);
  }));

  return { live, liveIntegrationIds, unverified };
}

/**
 * Busy blocks for a set of users over [start, end). Never throws for a provider
 * failure - those come back in `unverified`.
 */
export async function getBusyForUsers(userIds: number[], start: Date, end: Date): Promise<BusyLookup> {
  const ids = Array.from(new Set(userIds));
  const perUser = await Promise.all(ids.map(async userId => {
    try {
      return await lookupUser(userId, start, end);
    } catch (err) {
      console.error(`[calendarBusy] Lookup failed for user ${userId}:`, err);
      return { live: [] as Event[], liveIntegrationIds: new Set<number>(), unverified: [] as UnverifiedCalendar[] };
    }
  }));

  const liveIntegrationIds = new Set<number>();
  const events: Event[] = [];
  const unverified: UnverifiedCalendar[] = [];
  for (const u of perUser) {
    u.liveIntegrationIds.forEach(id => liveIntegrationIds.add(id));
    events.push(...u.live);
    unverified.push(...u.unverified);
  }

  // The mirror, minus calendars that just answered for themselves.
  const mirrored = await storage.getEventsByUserIds(ids, start, end);
  for (const event of mirrored) {
    if (event.calendarIntegrationId && liveIntegrationIds.has(event.calendarIntegrationId)) continue;
    events.push(event);
  }

  if (unverified.length > 0) {
    console.warn(
      `[calendarBusy] ${unverified.length} calendar(s) could not be verified: ` +
      unverified.map(u => `integration ${u.integrationId} (${u.type}, user ${u.userId}): ${u.reason}`).join('; ')
    );
  }

  return { events, unverified };
}

/** True when [start, end) overlaps any busy block. Touching edges do not overlap. */
export function overlapsBusy(events: Event[], start: Date, end: Date): boolean {
  return events.some(event => {
    const eventStart = new Date(event.startTime);
    const eventEnd = new Date(event.endTime);
    return start < eventEnd && end > eventStart;
  });
}
