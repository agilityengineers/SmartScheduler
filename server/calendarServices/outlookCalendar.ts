import { Event, InsertEvent, CalendarIntegration } from '@shared/schema';
import { storage } from '../storage';
import {
  generateOutlookAuthUrl,
  getOutlookTokens,
  revokeOutlookToken
} from '../utils/oauthUtils';
import {
  IntegrationStatus,
  ReconnectRequiredError,
  ensureFreshAccessToken,
  withIntegrationAuth,
  recordSyncSuccess,
  recordSyncFailure,
  getCalendarSelection,
  describeProviderError,
  type ProviderCalendar,
  type CalendarSyncResult,
} from '../utils/integrationTokens';
import axios from 'axios';
import { Client } from '@microsoft/microsoft-graph-client';
import type { Event as GraphEvent } from '@microsoft/microsoft-graph-types';

export class OutlookCalendarService {
  private userId: number;
  private integration: CalendarIntegration | undefined;

  constructor(userId: number) {
    this.userId = userId;
  }

  /**
   * Creates a Microsoft Graph API client with the given access token
   */
  private createGraphClient(accessToken: string): Client {
    return Client.init({
      authProvider: (done) => {
        done(null, accessToken);
      },
    });
  }

  /**
   * Builds the Microsoft Graph path for a calendar.
   *
   * Graph exposes the default calendar at /me/calendar and a named one at
   * /me/calendars/{id} - there is no /me/{id} form. handleAuthCallback stores
   * the real Graph calendar id, so interpolating it directly produced invalid
   * paths (e.g. /me/AAMkAG.../events) and every create/update/delete/sync call
   * failed with 404.
   */
  private calendarPath(calendarId?: string | null): string {
    if (!calendarId || calendarId === 'primary' || calendarId === 'calendar') {
      return '/me/calendar';
    }
    return `/me/calendars/${calendarId}`;
  }

  /**
   * Safely converts a Graph dateTimeTimeZone value to a Date object.
   *
   * Graph returns local wall-clock strings with no offset (e.g.
   * "2026-09-09T14:00:00.0000000") plus a separate timeZone field. Passing that
   * to new Date() makes Node interpret it in the *server's* timezone, shifting
   * every synced event whenever the server is not on the same zone. When the
   * payload says UTC (the Graph default) we pin the string to UTC explicitly.
   */
  private safelyConvertToDate(dateString: string | undefined, timeZone?: string | null): Date {
    if (!dateString) {
      return new Date();
    }

    let value = dateString;
    const hasExplicitOffset = /(?:Z|[+-]\d{2}:?\d{2})$/.test(value);
    if (!hasExplicitOffset && (!timeZone || timeZone.toUpperCase() === 'UTC')) {
      // Trim Graph's 7-digit fractional seconds to 3 so Date.parse accepts it.
      value = value.replace(/(\.\d{3})\d+$/, '$1') + 'Z';
    }

    const date = new Date(value);
    if (!isNaN(date.getTime())) {
      return date;
    }

    const fallback = new Date(dateString);
    return isNaN(fallback.getTime()) ? new Date() : fallback;
  }

  async initialize(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      // If integrationId is provided, initialize that specific integration
      const integration = await storage.getCalendarIntegration(integrationId);
      const valid = !!integration &&
        integration.userId === this.userId &&
        integration.type === 'outlook';
      this.integration = valid ? integration : undefined;
      return valid && !!integration!.isConnected;
    }

    // No id given: use a connection that works. The primary first, but never a
    // disconnected primary while a connected calendar sits next to it.
    const rows = (await storage.getCalendarIntegrations(this.userId)).filter(i => i.type === 'outlook');
    this.integration =
      rows.find(i => i.isPrimary && i.isConnected) ||
      rows.find(i => i.isConnected) ||
      rows.find(i => i.isPrimary) ||
      rows[0];

    return !!this.integration && !!this.integration.isConnected;
  }

  /**
   * True when the integration (the given one, or the default) is connected and
   * holds a usable access token, refreshing it first if it has expired.
   */
  async isAuthenticated(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      if (!await this.initialize(integrationId)) return false;
    } else if (!this.integration) {
      await this.initialize();
    }

    if (!this.integration || !this.integration.isConnected) {
      return false;
    }

    try {
      this.integration = await ensureFreshAccessToken(this.integration);
      return true;
    } catch (error) {
      // A dead grant has already been recorded on the row (and the user told);
      // anything else is transient and has been written to the row's error.
      console.error(
        `[OutlookCalendarService] Integration ${this.integration.id} is not usable:`,
        error instanceof Error ? error.message : error
      );
      return false;
    }
  }

  async getAuthUrl(state: string, originDomain?: string): Promise<string> {
    return generateOutlookAuthUrl(state, originDomain);
  }

  async handleAuthCallback(code: string, calendarId: string = 'primary', name?: string, originDomain?: string): Promise<CalendarIntegration> {
    // Exchange the authorization code for tokens
    const tokens = await getOutlookTokens(code, originDomain);

    // Get the access token and refresh token
    const accessToken = tokens.access_token || '';
    const refreshToken = tokens.refresh_token || '';

    // Determine when the token expires
    const expiresAt = new Date(tokens.expiry_date || Date.now() + 3600 * 1000);

    // Identify the account and its default calendar. The calendar id is what
    // identifies this connection, so reconnecting lands on the same row.
    let accountEmail: string | null = null;
    let defaultCalendarName: string | null = null;
    const headers = { Authorization: `Bearer ${accessToken}` };
    try {
      const userResponse = await axios.get('https://graph.microsoft.com/v1.0/me', { headers });
      accountEmail = userResponse.data?.mail || userResponse.data?.userPrincipalName || null;
    } catch (error) {
      console.error('Error fetching the Microsoft account profile:', describeProviderError(error));
    }
    if (calendarId === 'primary') {
      try {
        const calendarResponse = await axios.get('https://graph.microsoft.com/v1.0/me/calendar', { headers });
        if (calendarResponse.data?.id) {
          calendarId = calendarResponse.data.id;
          defaultCalendarName = calendarResponse.data.name || null;
        }
      } catch (error) {
        console.error('Error fetching Outlook calendar details:', describeProviderError(error));
        // Continue with default values if there was an error
      }
    }

    const existing = (await storage.getCalendarIntegrations(this.userId))
      .filter(i => i.type === 'outlook');
    // One row per Microsoft account: reuse the row for this calendar id, or
    // adopt a legacy row that never learned which account it was for.
    const match =
      existing.find(i => i.calendarId === calendarId) ||
      existing.find(i => !i.calendarId || i.calendarId === 'primary' || i.calendarId === 'calendar');

    const fields = {
      userId: this.userId,
      type: 'outlook',
      name: name || match?.name || accountEmail || defaultCalendarName || 'Outlook Calendar',
      accessToken,
      // Keep any existing refresh token if this exchange did not return one.
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt,
      calendarId,
      isConnected: true,
      status: IntegrationStatus.ACTIVE,
      error: null,
      metadata: {
        ...((match?.metadata as Record<string, unknown> | null) || {}),
        accountEmail,
      },
    };

    let integration: CalendarIntegration | undefined;
    if (match) {
      console.log(`[OutlookCalendarService] Reconnecting existing integration ${match.id}`);
      integration = await storage.updateCalendarIntegration(match.id, fields as any);
    } else {
      const created = await storage.createCalendarIntegration({ ...fields, refreshToken, isPrimary: false } as any);
      // status is not part of the insert shape; set it explicitly.
      integration = await storage.updateCalendarIntegration(created.id, {
        status: fields.status, error: null,
      }) ?? created;
    }

    // Return the non-null integration or throw an error
    if (!integration) {
      throw new Error('Failed to create calendar integration');
    }

    this.integration = integration;
    return integration;
  }

  /**
   * Runs a Graph call for one integration with a valid token, refreshing it
   * first when it has expired and once more if Graph rejects it.
   */
  private call<T>(integration: CalendarIntegration, fn: (client: Client) => Promise<T>): Promise<T> {
    return withIntegrationAuth(integration, fresh => fn(this.createGraphClient(fresh.accessToken || '')));
  }

  private isNotFound(error: any): boolean {
    const status = error?.statusCode ?? error?.response?.status;
    return status === 404 || status === 410;
  }

  async listEvents(startDate: Date, endDate: Date, integrationId?: number): Promise<Event[]> {
    if (integrationId) {
      // If integrationId is provided, list events for that specific integration
      const integration = await storage.getCalendarIntegration(integrationId);
      
      if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
        throw new Error('Invalid calendar integration ID');
      }
      
      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
      
      // Filter events for this specific calendar integration
      const allEvents = await storage.getEvents(this.userId, startDate, endDate);
      return allEvents.filter(event => 
        event.calendarType === 'outlook' && 
        event.calendarIntegrationId === integrationId);
    }
    else {
      // Otherwise use the current integration
      if (!await this.isAuthenticated()) {
        throw new Error('Not authenticated with Outlook Calendar');
      }
      
      // In a real implementation, this would call the Outlook Calendar API
      const allEvents = await storage.getEvents(this.userId, startDate, endDate);
      
      if (this.integration) {
        // If there's a current integration, just show events for that integration
        return allEvents.filter(event => 
          event.calendarType === 'outlook' && 
          event.calendarIntegrationId === this.integration?.id);
      } else {
        // Otherwise show all Outlook events
        return allEvents.filter(event => event.calendarType === 'outlook');
      }
    }
  }

  async createEvent(event: InsertEvent): Promise<Event> {
    console.log('[OutlookCalendarService] Creating event in Outlook Calendar');

    let integration;

    // If calendarIntegrationId is specified, validate it belongs to the user and is an Outlook calendar
    if (event.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(event.calendarIntegrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
        throw new Error('Invalid calendar integration ID');
      }

      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    }
    // Otherwise default to the current integration
    else if (this.integration) {
      integration = this.integration;
      event.calendarIntegrationId = this.integration.id;
    }
    // If no integration specified and no current integration, use any connected Outlook integration
    else {
      const integrations = await storage.getCalendarIntegrations(this.userId);
      integration = integrations.find(i => i.type === 'outlook' && i.isConnected);

      if (!integration) {
        throw new Error('Not authenticated with Outlook Calendar');
      }

      event.calendarIntegrationId = integration.id;
    }

    // Bookings go to the calendar picked under "Add bookings to" in Manage -
    // the account's default calendar unless the user chose another.
    const calendarPath = this.calendarPath(getCalendarSelection(integration).writeCalendarId);
    console.log('[OutlookCalendarService] Using calendar path:', calendarPath);

    // Convert our event model to Microsoft Graph event format
    let startTime = event.startTime;
    let endTime = event.endTime;

    // Make sure startTime and endTime are Date objects
    if (typeof startTime === 'string') {
      startTime = new Date(startTime);
    }

    if (typeof endTime === 'string') {
      endTime = new Date(endTime);
    }

    // Prepare attendees list if available
    const attendees = [];
    if (event.attendees && Array.isArray(event.attendees)) {
      for (const attendee of event.attendees) {
        if (typeof attendee === 'string') {
          // If it's just an email string
          attendees.push({
            emailAddress: { address: attendee },
            type: 'required'
          });
        } else if (typeof attendee === 'object' && attendee.email) {
          // If it's an object with email and possibly name
          attendees.push({
            emailAddress: {
              address: attendee.email,
              name: attendee.name || undefined
            },
            type: 'required'
          });
        }
      }
    }

    // Create the Outlook Calendar event
    const outlookEvent: any = {
      subject: event.title,
      body: {
        contentType: 'text',
        content: event.description || ''
      },
      start: {
        dateTime: startTime.toISOString(),
        timeZone: event.timezone || 'UTC',
      },
      end: {
        dateTime: endTime.toISOString(),
        timeZone: event.timezone || 'UTC',
      },
      isAllDay: event.isAllDay || false,
      location: event.location ? {
        displayName: event.location
      } : undefined,
      attendees: attendees.length > 0 ? attendees : undefined
    };

    // Add online meeting if meetingUrl is provided
    if (event.meetingUrl) {
      outlookEvent.onlineMeeting = {
        joinUrl: event.meetingUrl
      };
    }

    console.log('[OutlookCalendarService] Creating event:', JSON.stringify(outlookEvent, null, 2));

    try {
      // Call the Microsoft Graph API to create the event
      const response = await this.call(integration, client =>
        client.api(`${calendarPath}/events`).post(outlookEvent)
      );

      console.log('[OutlookCalendarService] Event created successfully:', response.id);

      // Create the event in our storage with the external ID from Outlook
      const createdEvent = await storage.createEvent({
        ...event,
        externalId: response.id,
        calendarType: 'outlook'
      });

      return createdEvent;
    } catch (error: any) {
      console.error(
        '[OutlookCalendarService] Error creating event in Outlook Calendar:',
        describeProviderError(error)
      );
      // Keep the reason when the connection itself is dead, so the caller can say so.
      if (error instanceof ReconnectRequiredError) throw error;
      throw new Error(`Failed to create Outlook Calendar event: ${describeProviderError(error)}`);
    }
  }

  async updateEvent(eventId: number, event: Partial<Event>): Promise<Event | undefined> {
    console.log('[OutlookCalendarService] Updating event:', eventId);

    const existingEvent = await storage.getEvent(eventId);
    if (!existingEvent) {
      return undefined;
    }

    // Verify the event belongs to this user and is an Outlook event
    if (existingEvent.userId !== this.userId || existingEvent.calendarType !== 'outlook') {
      throw new Error('Not authorized to update this event');
    }

    // Check if the calendarIntegrationId is being changed, and if so, validate it
    if (event.calendarIntegrationId && event.calendarIntegrationId !== existingEvent.calendarIntegrationId) {
      const calendarIntegration = await storage.getCalendarIntegration(event.calendarIntegrationId);
      if (!calendarIntegration || calendarIntegration.userId !== this.userId || calendarIntegration.type !== 'outlook') {
        throw new Error('Invalid calendar integration ID');
      }

      if (!calendarIntegration.isConnected) {
        throw new Error('Target calendar is not connected');
      }
    }

    // Get the integration to use
    let integration;

    // If the event has a calendarIntegrationId, verify that calendar is connected
    if (existingEvent.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(existingEvent.calendarIntegrationId);
      if (!integration || !integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    }
    // If no calendarIntegrationId on the event, verify we're connected to any Outlook calendar
    else if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Outlook Calendar');
    }

    // If we have no external ID, we can't update the Outlook Calendar event
    if (!existingEvent.externalId) {
      console.warn('[OutlookCalendarService] No external ID for event, only updating local storage');
      return storage.updateEvent(eventId, event);
    }

    const target = integration ?? this.integration;
    if (!target) {
      throw new Error('Not authenticated with Outlook Calendar');
    }
    const externalId = existingEvent.externalId;

    try {
      // First get the current event from Outlook Calendar. Graph addresses an
      // event by id alone, whichever calendar it sits on.
      const currentEvent = await this.call(target, client =>
        client.api(`/me/events/${externalId}`).get()
      );

      // Update the event fields that were provided
      const updatedEvent: any = { ...currentEvent };

      if (event.title !== undefined) {
        updatedEvent.subject = event.title;
      }

      if (event.description !== undefined) {
        updatedEvent.body = {
          contentType: 'text',
          content: event.description
        };
      }

      if (event.startTime !== undefined) {
        let startTime = event.startTime;
        // Make sure startTime is a Date object
        if (typeof startTime === 'string') {
          startTime = new Date(startTime);
        }

        updatedEvent.start = {
          dateTime: startTime.toISOString(),
          timeZone: event.timezone || existingEvent.timezone || 'UTC'
        };
      }

      if (event.endTime !== undefined) {
        let endTime = event.endTime;
        // Make sure endTime is a Date object
        if (typeof endTime === 'string') {
          endTime = new Date(endTime);
        }

        updatedEvent.end = {
          dateTime: endTime.toISOString(),
          timeZone: event.timezone || existingEvent.timezone || 'UTC'
        };
      }

      if (event.location !== undefined) {
        updatedEvent.location = {
          displayName: event.location
        };
      }

      if (event.isAllDay !== undefined) {
        updatedEvent.isAllDay = event.isAllDay;
      }

      // Call the Microsoft Graph API to update the event
      await this.call(target, client =>
        client.api(`/me/events/${externalId}`).update(updatedEvent)
      );

      console.log('[OutlookCalendarService] Event updated successfully');
    } catch (error: any) {
      console.error('[OutlookCalendarService] Error updating event in Outlook Calendar:', error);
      if (error.response) {
        console.error('[OutlookCalendarService] Error response:', error.response.data);
      }
      console.warn('[OutlookCalendarService] Continuing with local database update despite Outlook Calendar API error');
    }

    // Update the event in our storage
    return storage.updateEvent(eventId, event);
  }

  async deleteEvent(eventId: number): Promise<boolean> {
    console.log('[OutlookCalendarService] Deleting event:', eventId);

    const existingEvent = await storage.getEvent(eventId);

    if (!existingEvent) {
      return false;
    }

    // Verify the event belongs to this user and is an Outlook event
    if (existingEvent.userId !== this.userId || existingEvent.calendarType !== 'outlook') {
      throw new Error('Not authorized to delete this event');
    }

    // Get the integration to use
    let integration;

    // If there's a calendarIntegrationId, verify we have access to that integration
    if (existingEvent.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(existingEvent.calendarIntegrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
        throw new Error('Cannot delete event from this calendar integration');
      }

      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    }
    // If no calendarIntegrationId on the event, verify we're connected to any Outlook calendar
    else if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Outlook Calendar');
    }

    // If we have no external ID, we can't delete the Outlook Calendar event
    if (!existingEvent.externalId) {
      console.warn('[OutlookCalendarService] No external ID for event, only deleting from local storage');
      return storage.deleteEvent(eventId);
    }

    const target = integration ?? this.integration;
    if (!target) {
      throw new Error('Not authenticated with Outlook Calendar');
    }
    const externalId = existingEvent.externalId;

    try {
      // Graph addresses an event by id alone, whichever calendar it sits on.
      await this.call(target, client => client.api(`/me/events/${externalId}`).delete());

      console.log('[OutlookCalendarService] Event deleted successfully from Outlook Calendar');
    } catch (error: any) {
      console.error('[OutlookCalendarService] Error deleting event from Outlook Calendar:', error);
      if (error.response) {
        console.error('[OutlookCalendarService] Error response:', error.response.data);
      }
      console.warn('[OutlookCalendarService] Continuing with local database deletion despite Outlook Calendar API error');
    }

    // Delete the event from our storage
    return storage.deleteEvent(eventId);
  }

  async syncEvents(integrationId?: number): Promise<CalendarSyncResult> {
    let integration: CalendarIntegration | undefined;

    if (integrationId) {
      // If integrationId is provided, sync that specific integration
      integration = await storage.getCalendarIntegration(integrationId);

      if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
        throw new Error('Invalid calendar integration ID');
      }

      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    } else {
      // Otherwise sync the current integration
      if (!await this.isAuthenticated()) {
        throw new Error('Not authenticated with Outlook Calendar');
      }
      integration = this.integration;
    }

    if (!integration) {
      throw new Error('No active Outlook Calendar integration');
    }
    const target = integration;

    // Set sync window to last 30 days and next 90 days
    const timeMin = new Date();
    timeMin.setDate(timeMin.getDate() - 30); // 30 days in the past

    const timeMax = new Date();
    timeMax.setDate(timeMax.getDate() + 90); // 90 days in the future

    try {
      // Every calendar ticked under "Check for conflicts" in Manage. The
      // account's default calendar when nothing has been chosen.
      const { conflictCalendarIds } = getCalendarSelection(target);
      console.log(
        `[OutlookCalendarService] Syncing integration ${target.id} - ${conflictCalendarIds.length} calendar(s)`
      );

      const outlookEvents: GraphEvent[] = [];
      let calendarsFetched = 0;

      for (const calendarId of conflictCalendarIds) {
        const calendarPath = this.calendarPath(calendarId);
        try {
          // calendarView expands recurring events into instances. Page through
          // the whole window: Graph returns at most $top items per page, so a
          // busy calendar previously lost everything past the first 250.
          const page = await this.call(target, async client => {
            const collected: GraphEvent[] = [];
            let request: any = client
              .api(`${calendarPath}/calendarView`)
              .query({
                startDateTime: timeMin.toISOString(),
                endDateTime: timeMax.toISOString(),
                $top: 250,
                $orderby: 'start/dateTime'
              });

            while (request) {
              const response: any = await request.get();
              collected.push(...((response.value || []) as GraphEvent[]));
              const nextLink = response['@odata.nextLink'];
              request = nextLink ? client.api(nextLink) : null;
            }
            return collected;
          });
          outlookEvents.push(...page);
          calendarsFetched++;
        } catch (error) {
          // A calendar the user has since left or deleted must not stop the
          // others from syncing; its events fall out in the prune pass below.
          if (this.isNotFound(error) && conflictCalendarIds.length > 1) {
            console.warn(`[OutlookCalendarService] Calendar ${calendarPath} is no longer available; skipping it`);
            continue;
          }
          throw error;
        }
      }

      if (calendarsFetched === 0) {
        throw new Error('None of the selected calendars could be read');
      }

      console.log(`[OutlookCalendarService] Found ${outlookEvents.length} events in Outlook Calendar`);

      // Get existing events from our database
      const existingEvents = await storage.getEvents(this.userId, timeMin, timeMax);

      // Create a map of external IDs to existing events for quick lookup
      const existingEventMap = new Map<string, Event>();
      for (const event of existingEvents) {
        if (event.externalId && event.calendarType === 'outlook') {
          existingEventMap.set(event.externalId, event);
        }
      }

      // Events to create in our database (exist in Outlook but not in our DB)
      const eventsToCreate: InsertEvent[] = [];
      // External ids still present in Outlook, used below to prune local copies
      // of events that were deleted upstream.
      const seenExternalIds = new Set<string>();
      let updatedCount = 0;

      // Process each Outlook Calendar event
      for (const outlookEvent of outlookEvents) {
        // Skip events without an ID or start/end times
        if (!outlookEvent.id || !outlookEvent.start || !outlookEvent.end) {
          continue;
        }

        // A meeting its organiser cancelled lingers on the calendar until the
        // user dismisses it. It is not happening, so it must not block time:
        // leave it out of seenExternalIds and the prune pass removes any copy.
        if (outlookEvent.isCancelled) {
          continue;
        }

        if (seenExternalIds.has(outlookEvent.id)) {
          continue;
        }
        seenExternalIds.add(outlookEvent.id);

        const mapped = {
          title: outlookEvent.subject || 'Untitled Event',
          description: outlookEvent.bodyPreview || outlookEvent.body?.content || '',
          startTime: this.safelyConvertToDate(outlookEvent.start?.dateTime, outlookEvent.start?.timeZone),
          endTime: this.safelyConvertToDate(outlookEvent.end?.dateTime, outlookEvent.end?.timeZone),
          location: outlookEvent.location?.displayName || '',
          timezone: outlookEvent.start?.timeZone || 'UTC',
          isAllDay: outlookEvent.isAllDay || false,
          meetingUrl: outlookEvent.onlineMeeting?.joinUrl || ''
        };

        const existing = existingEventMap.get(outlookEvent.id);

        if (!existing) {
          // Convert the Outlook Calendar event to our format
          const newEvent: InsertEvent = {
            userId: this.userId,
            calendarIntegrationId: target.id,
            calendarType: 'outlook',
            externalId: outlookEvent.id,
            ...mapped
          };

          eventsToCreate.push(newEvent);
        } else if (
          // Mirror edits made in Outlook. Without this an event moved or renamed
          // upstream kept its stale local time and kept blocking the wrong slot.
          existing.title !== mapped.title ||
          new Date(existing.startTime).getTime() !== mapped.startTime.getTime() ||
          new Date(existing.endTime).getTime() !== mapped.endTime.getTime() ||
          (existing.location || '') !== mapped.location ||
          !!existing.isAllDay !== mapped.isAllDay
        ) {
          try {
            await storage.updateEvent(existing.id, mapped);
            updatedCount++;
          } catch (error: any) {
            console.error('[OutlookCalendarService] Error updating event:', error);
          }
        }
      }

      // Create events in our database
      let createdCount = 0;
      for (const event of eventsToCreate) {
        try {
          await storage.createEvent(event);
          createdCount++;
        } catch (error: any) {
          console.error('[OutlookCalendarService] Error creating event:', error);
        }
      }

      // Prune local events for this integration that no longer exist in Outlook.
      // Scoped to this integration and this sync window so locally-created and
      // other-provider events are never touched.
      let deletedCount = 0;
      for (const event of existingEvents) {
        if (
          event.calendarType === 'outlook' &&
          event.calendarIntegrationId === target.id &&
          event.externalId &&
          !seenExternalIds.has(event.externalId)
        ) {
          try {
            await storage.deleteEvent(event.id);
            deletedCount++;
          } catch (error: any) {
            console.error('[OutlookCalendarService] Error deleting stale event:', error);
          }
        }
      }

      console.log(
        `[OutlookCalendarService] Sync summary for integration ${target.id} - fetched: ${seenExternalIds.size}, ` +
        `created: ${createdCount}, updated: ${updatedCount}, removed: ${deletedCount}`
      );

      // Only now - after the provider actually answered - does last_synced move.
      await recordSyncSuccess(target.id);

      return {
        fetched: seenExternalIds.size,
        created: createdCount,
        updated: updatedCount,
        removed: deletedCount,
      };
    } catch (error: any) {
      console.error(
        `[OutlookCalendarService] Sync failed for integration ${target.id}:`,
        describeProviderError(error)
      );
      await recordSyncFailure(target.id, error);
      if (error instanceof ReconnectRequiredError) throw error;
      throw new Error(`Failed to sync Outlook Calendar: ${describeProviderError(error)}`);
    }
  }

  /** Lists the calendars in the connected Microsoft account, for the Manage picker. */
  async listCalendars(integrationId: number): Promise<ProviderCalendar[]> {
    const integration = await storage.getCalendarIntegration(integrationId);
    if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
      throw new Error('Invalid calendar integration ID');
    }
    if (!integration.isConnected) {
      throw new Error('Calendar is not connected');
    }

    const calendars = await this.call(integration, async client => {
      const collected: any[] = [];
      let request: any = client.api('/me/calendars').query({ $top: 100 });
      while (request) {
        const response: any = await request.get();
        collected.push(...(response.value || []));
        const nextLink = response['@odata.nextLink'];
        request = nextLink ? client.api(nextLink) : null;
      }
      return collected;
    });

    return calendars
      .filter(calendar => !!calendar.id)
      .map(calendar => ({
        id: calendar.id as string,
        name: calendar.name || 'Calendar',
        primary: !!calendar.isDefaultCalendar,
        canWrite: calendar.canEdit !== false,
      }));
  }

  /**
   * Destroys our copy of the tokens on disconnect.
   *
   * Microsoft has no endpoint for an app to revoke its own delegated grant (the
   * user or an admin does that), so discarding the tokens is what actually ends
   * our access. Previously disconnecting only flipped a flag and left live
   * tokens in the database.
   */
  private async revokeAndClear(integration: CalendarIntegration): Promise<void> {
    if (integration.refreshToken || integration.accessToken) {
      await revokeOutlookToken(integration.refreshToken || integration.accessToken || '').catch(() => false);
    }

    await storage.updateCalendarIntegration(integration.id, {
      isConnected: false,
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      // A deliberate disconnect, not a failure: the UI offers "Connect", not "Reconnect".
      status: IntegrationStatus.DISCONNECTED,
      error: null,
    });
  }

  async disconnect(integrationId?: number): Promise<boolean> {
    // If integrationId is provided, disconnect that specific integration
    if (integrationId) {
      const integration = await storage.getCalendarIntegration(integrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'outlook') {
        return false;
      }
      
      await this.revokeAndClear(integration);

      // Clear this.integration if it was the one that was disconnected
      if (this.integration && this.integration.id === integrationId) {
        this.integration = undefined;
      }
      
      return true;
    }
    // Otherwise disconnect the current integration
    else if (this.integration) {
      await this.revokeAndClear(this.integration);

      this.integration = undefined;
      return true;
    }
    
    return false;
  }
}
