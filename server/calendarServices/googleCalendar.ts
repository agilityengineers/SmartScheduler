import { Event, InsertEvent, CalendarIntegration } from '@shared/schema';
import { storage } from '../storage';
import {
  createGoogleOAuth2Client,
  generateGoogleAuthUrl,
  getGoogleTokens,
  revokeGoogleToken
} from '../utils/oauthUtils';
import { google, calendar_v3 } from 'googleapis';
import * as crypto from 'crypto';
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

export class GoogleCalendarService {
  private userId: number;
  private integration: CalendarIntegration | undefined;

  constructor(userId: number) {
    this.userId = userId;
  }

  async initialize(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      // If integrationId is provided, initialize that specific integration
      const integration = await storage.getCalendarIntegration(integrationId);
      const valid = !!integration &&
        integration.userId === this.userId &&
        integration.type === 'google';
      this.integration = valid ? integration : undefined;
      return valid && !!integration!.isConnected;
    }

    // No id given: use a connection that works. The primary first, but never a
    // disconnected primary while a connected calendar sits next to it - that
    // sent every caller to a dead token and made sync a silent no-op.
    const rows = (await storage.getCalendarIntegrations(this.userId)).filter(i => i.type === 'google');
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
        `[GoogleCalendarService] Integration ${this.integration.id} is not usable:`,
        error instanceof Error ? error.message : error
      );
      return false;
    }
  }

  async getAuthUrl(state: string, originDomain?: string): Promise<string> {
    return generateGoogleAuthUrl(state, originDomain);
  }

  async handleAuthCallback(code: string, calendarId: string = 'primary', name?: string, originDomain?: string): Promise<CalendarIntegration> {
    // Exchange the authorization code for tokens
    const tokens = await getGoogleTokens(code, originDomain);

    // Google's consent screen lets people untick individual permissions. Without
    // calendar access every later call would 403, so stop here with something
    // the user can act on instead of saving a connection that cannot work.
    const granted = (tokens.scope || '').split(' ').filter(Boolean);
    const hasCalendarAccess = granted.some(
      scope => scope.endsWith('/auth/calendar.events') || scope.endsWith('/auth/calendar')
    );
    if (granted.length > 0 && !hasCalendarAccess) {
      throw new Error(
        'Calendar access was not granted. Connect again and leave the calendar permissions ' +
        "ticked on Google's consent screen."
      );
    }

    // Determine when the token expires
    const expiresAt = new Date(tokens.expiry_date || Date.now() + 3600 * 1000);

    // Get the access token and refresh token
    const accessToken = tokens.access_token || '';
    const refreshToken = tokens.refresh_token || '';

    const accountEmail = this.emailFromIdToken(tokens.id_token);

    // Resolve the account's own calendar. Its id is what identifies this
    // connection, so reconnecting the same account lands on the same row.
    if (calendarId === 'primary') {
      try {
        const oauth2Client = createGoogleOAuth2Client(originDomain);
        oauth2Client.setCredentials({ access_token: accessToken });
        const calendar = google.calendar({ version: 'v3', auth: oauth2Client });

        const calendarList = await calendar.calendarList.list();
        const items = calendarList.data.items || [];
        const primaryCalendar = items.find(c => c.primary) || items[0];
        if (primaryCalendar?.id) {
          calendarId = primaryCalendar.id;
        }
      } catch (error) {
        console.error('Error fetching Google calendar details:', describeProviderError(error));
      }

      // A Google account's primary calendar id is its email address, so the id
      // token gives the same answer when the calendar list could not be read.
      if (calendarId === 'primary' && accountEmail) {
        calendarId = accountEmail;
      }
    }

    const existing = (await storage.getCalendarIntegrations(this.userId))
      .filter(i => i.type === 'google');
    // One row per Google account: reuse the row for this calendar id, or adopt a
    // legacy row that never learned which account it was for.
    const match =
      existing.find(i => i.calendarId === calendarId) ||
      existing.find(i => !i.calendarId || i.calendarId === 'primary');

    const fields = {
      userId: this.userId,
      type: 'google',
      name: name || match?.name || accountEmail || 'Google Calendar',
      accessToken,
      // Google only returns a refresh token on the first consent for a client.
      // Never overwrite a stored one with an empty value on reconnect, or the
      // integration silently loses the ability to refresh.
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt,
      calendarId,
      isConnected: true,
      status: IntegrationStatus.ACTIVE,
      error: null,
      scope: tokens.scope || null,
      metadata: {
        ...((match?.metadata as Record<string, unknown> | null) || {}),
        accountEmail: accountEmail || (calendarId.includes('@') ? calendarId : null),
      },
    };

    let integration: CalendarIntegration | undefined;
    if (match) {
      console.log(`[GoogleCalendarService] Reconnecting existing integration ${match.id} (${calendarId})`);
      integration = await storage.updateCalendarIntegration(match.id, fields as any);
    } else {
      const created = await storage.createCalendarIntegration({ ...fields, refreshToken, isPrimary: false } as any);
      // status/scope are not part of the insert shape; set them explicitly.
      integration = await storage.updateCalendarIntegration(created.id, {
        status: fields.status, error: null, scope: fields.scope,
      }) ?? created;
    }

    // Return the non-null integration or throw an error
    if (!integration) {
      throw new Error('Failed to create calendar integration');
    }

    this.integration = integration;
    return integration;
  }

  /** Reads the account email out of the id token Google returns with the 'email' scope. */
  private emailFromIdToken(idToken?: string | null): string | null {
    if (!idToken) return null;
    try {
      const payload = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
      return typeof payload.email === 'string' ? payload.email : null;
    } catch {
      return null;
    }
  }

  /**
   * Runs a Calendar API call for one integration with a valid token.
   *
   * The client is given the access token only. Refreshing is integrationTokens'
   * job, so a new token is always saved and a dead grant is always recorded -
   * googleapis' built-in refresh did neither.
   */
  private call<T>(
    integration: CalendarIntegration,
    fn: (calendar: calendar_v3.Calendar) => Promise<T>
  ): Promise<T> {
    return withIntegrationAuth(integration, fresh => {
      const oauth2Client = createGoogleOAuth2Client();
      oauth2Client.setCredentials({ access_token: fresh.accessToken });
      return fn(google.calendar({ version: 'v3', auth: oauth2Client }));
    });
  }

  private isNotFound(error: any): boolean {
    const status = error?.response?.status ?? error?.code;
    return status === 404 || status === 410;
  }

  /** Calendars an event of this connection may live on, most likely first. */
  private candidateCalendarIds(integration: CalendarIntegration): string[] {
    const selection = getCalendarSelection(integration);
    return Array.from(new Set([
      selection.writeCalendarId,
      integration.calendarId || 'primary',
      ...selection.conflictCalendarIds,
    ]));
  }

  private async locateEvent(integration: CalendarIntegration, externalId: string) {
    for (const calendarId of this.candidateCalendarIds(integration)) {
      try {
        const response = await this.call(integration, calendar =>
          calendar.events.get({ calendarId, eventId: externalId })
        );
        return { calendarId, googleEvent: response.data };
      } catch (error) {
        if (!this.isNotFound(error)) throw error;
      }
    }
    return null;
  }

  private async removeRemoteEvent(integration: CalendarIntegration, externalId: string): Promise<void> {
    for (const calendarId of this.candidateCalendarIds(integration)) {
      try {
        await this.call(integration, calendar =>
          calendar.events.delete({ calendarId, eventId: externalId })
        );
        return;
      } catch (error) {
        // Not on this calendar (or already gone) - try the next one.
        if (!this.isNotFound(error)) throw error;
      }
    }
  }

  async listEvents(startDate: Date, endDate: Date, integrationId?: number): Promise<Event[]> {
    if (integrationId) {
      // If integrationId is provided, list events for that specific integration
      const integration = await storage.getCalendarIntegration(integrationId);
      
      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
        throw new Error('Invalid calendar integration ID');
      }
      
      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
      
      // Filter events for this specific calendar integration
      const allEvents = await storage.getEvents(this.userId, startDate, endDate);
      return allEvents.filter(event => 
        event.calendarType === 'google' && 
        event.calendarIntegrationId === integrationId);
    }
    else {
      // Otherwise use the current integration
      if (!await this.isAuthenticated()) {
        throw new Error('Not authenticated with Google Calendar');
      }
      
      // In a real implementation, this would call the Google Calendar API
      const allEvents = await storage.getEvents(this.userId, startDate, endDate);
      
      if (this.integration) {
        // If there's a current integration, just show events for that integration
        return allEvents.filter(event => 
          event.calendarType === 'google' && 
          event.calendarIntegrationId === this.integration?.id);
      } else {
        // Otherwise show all Google events
        return allEvents.filter(event => event.calendarType === 'google');
      }
    }
  }

  async createEvent(
    event: InsertEvent,
    options: { createMeetLink?: boolean; sendUpdates?: 'all' | 'externalOnly' | 'none' } = {}
  ): Promise<Event> {
    console.log('[GoogleCalendarService] Creating event:', event.title);
    
    // Get the integration to use
    let integration;
    
    // If calendarIntegrationId is specified, validate it belongs to the user and is a Google calendar
    if (event.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(event.calendarIntegrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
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
    // If no integration specified and no current integration, use any connected Google integration
    else {
      const integrations = await storage.getCalendarIntegrations(this.userId);
      integration = integrations.find(i => i.type === 'google' && i.isConnected);
      
      if (!integration) {
        throw new Error('Not authenticated with Google Calendar');
      }
      
      event.calendarIntegrationId = integration.id;
    }
    
    // Bookings go to the calendar picked under "Add bookings to" in Manage -
    // the account's own calendar unless the user chose another.
    const calendarId = getCalendarSelection(integration).writeCalendarId;
    console.log('[GoogleCalendarService] Using calendar ID:', calendarId);
    
    // Convert our event model to Google Calendar event format
    let startTime = event.startTime; 
    let endTime = event.endTime;
    
    // Make sure startTime and endTime are Date objects
    if (typeof startTime === 'string') {
      startTime = new Date(startTime);
    }
    
    if (typeof endTime === 'string') {
      endTime = new Date(endTime);
    }
    
    // Format meeting type information for description
    let locationInfo = '';
    if (event.location) {
      locationInfo = `\nLocation: ${event.location}`;
    }
    if (event.meetingUrl) {
      locationInfo = `\nMeeting URL: ${event.meetingUrl}`;
    }
    
    // Prepare attendees list if available
    const attendees = [];
    if (event.attendees && Array.isArray(event.attendees)) {
      for (const attendee of event.attendees) {
        if (typeof attendee === 'string') {
          // If it's just an email string
          attendees.push({ email: attendee });
        } else if (typeof attendee === 'object' && attendee.email) {
          // If it's an object with email and possibly name
          attendees.push({
            email: attendee.email,
            displayName: attendee.name || undefined
          });
        }
      }
    }
    
    // Create the Google Calendar event
    const googleEvent = {
      summary: event.title,
      description: event.description + locationInfo,
      start: {
        dateTime: startTime.toISOString(),
        timeZone: event.timezone || 'UTC',
      },
      end: {
        dateTime: endTime.toISOString(),
        timeZone: event.timezone || 'UTC',
      },
      attendees: attendees.length > 0 ? attendees : undefined,
      location: event.location || undefined,
      conferenceData: options.createMeetLink
        ? {
            // Ask Google to mint a new Meet conference on this event.
            createRequest: {
              requestId: crypto.randomBytes(16).toString('hex'),
              conferenceSolutionKey: { type: 'hangoutsMeet' }
            }
          }
        : event.meetingUrl
        ? {
            entryPoints: [
              {
                entryPointType: 'video',
                uri: event.meetingUrl,
                label: 'Meeting URL'
              }
            ],
            conferenceSolution: {
              name: 'Custom Meeting'
            }
          }
        : undefined
    };
    
    console.log('[GoogleCalendarService] Creating event in Google Calendar:', googleEvent.summary);
    
    try {
      // Call the Google Calendar API to create the event
      const response = await this.call(integration, calendar => calendar.events.insert({
        calendarId,
        requestBody: googleEvent,
        conferenceDataVersion: (options.createMeetLink || event.meetingUrl) ? 1 : 0,
        sendUpdates: options.sendUpdates
      }));
      
      console.log('[GoogleCalendarService] Event created successfully with ID:', response.data.id);
      
      // Get the Google Calendar event ID
      const externalId = response.data.id;

      // When Google minted a Meet conference, carry the link back on the stored
      // event so callers (and confirmation emails) can use it.
      let meetingUrl = event.meetingUrl;
      if (options.createMeetLink) {
        const generated =
          response.data.hangoutLink ||
          response.data.conferenceData?.entryPoints?.find(ep => ep.entryPointType === 'video')?.uri;
        if (generated) {
          meetingUrl = generated;
          console.log('[GoogleCalendarService] Google Meet link created:', generated);
        } else {
          console.warn('[GoogleCalendarService] Meet link requested but none returned by Google');
        }
      }
      
      // Create the event in our storage
      const createdEvent = await storage.createEvent({
        ...event,
        meetingUrl,
        externalId,
        calendarType: 'google'
      });

      return createdEvent;
    } catch (error: any) {
      console.error(
        '[GoogleCalendarService] Error creating event in Google Calendar:',
        describeProviderError(error)
      );
      // Keep the reason when the connection itself is dead, so the caller can say so.
      if (error instanceof ReconnectRequiredError) throw error;
      throw new Error(`Failed to create event in Google Calendar: ${describeProviderError(error)}`);
    }
  }

  async updateEvent(eventId: number, event: Partial<Event>): Promise<Event | undefined> {
    console.log('[GoogleCalendarService] Updating event:', eventId);
    
    const existingEvent = await storage.getEvent(eventId);
    if (!existingEvent) {
      return undefined;
    }
    
    // Verify the event belongs to this user and is a Google event
    if (existingEvent.userId !== this.userId || existingEvent.calendarType !== 'google') {
      throw new Error('Not authorized to update this event');
    }
    
    // Get the integration to use
    let integration;
    
    // Check if the calendarIntegrationId is being changed, and if so, validate it
    if (event.calendarIntegrationId && event.calendarIntegrationId !== existingEvent.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(event.calendarIntegrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
        throw new Error('Invalid calendar integration ID');
      }
      
      if (!integration.isConnected) {
        throw new Error('Target calendar is not connected');
      }
    }
    // Otherwise use the existing integration
    else if (existingEvent.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(existingEvent.calendarIntegrationId);
      if (!integration || !integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    }
    // If no calendarIntegrationId on the event, verify we're connected to any Google calendar
    else if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Google Calendar');
    }
    
    // If we have no external ID, we can't update the Google Calendar event
    if (!existingEvent.externalId) {
      console.warn('[GoogleCalendarService] No external ID for event, only updating local storage');
      return storage.updateEvent(eventId, event);
    }
    
    const target = integration ?? this.integration;
    if (!target) {
      throw new Error('Not authenticated with Google Calendar');
    }
    
    try {
      // Find the event on whichever of this connection's calendars holds it
      const located = await this.locateEvent(target, existingEvent.externalId);
      if (!located) {
        throw new Error('Event no longer exists in Google Calendar');
      }
      const { calendarId, googleEvent } = located;
      
      // Update the Google Calendar event with the new data
      if (event.title) {
        googleEvent.summary = event.title;
      }
      
      if (event.description) {
        googleEvent.description = event.description;
      }
      
      if (event.startTime) {
        let startTime = event.startTime;
        // Make sure startTime is a Date object
        if (typeof startTime === 'string') {
          startTime = new Date(startTime);
        }
        
        googleEvent.start = {
          dateTime: startTime.toISOString(),
          timeZone: event.timezone || existingEvent.timezone || 'UTC'
        };
      }
      
      if (event.endTime) {
        let endTime = event.endTime;
        // Make sure endTime is a Date object
        if (typeof endTime === 'string') {
          endTime = new Date(endTime);
        }
        
        googleEvent.end = {
          dateTime: endTime.toISOString(),
          timeZone: event.timezone || existingEvent.timezone || 'UTC'
        };
      }
      
      if (event.location) {
        googleEvent.location = event.location;
      }
      
      // Call the Google Calendar API to update the event
      const externalId = existingEvent.externalId;
      const updateResponse = await this.call(target, calendar => calendar.events.update({
        calendarId,
        eventId: externalId,
        requestBody: googleEvent
      }));
      
      console.log('[GoogleCalendarService] Event updated successfully:', updateResponse.data.id);
    } catch (error: any) {
      console.error('[GoogleCalendarService] Error updating event in Google Calendar:', error);
      if (error.response) {
        console.error('[GoogleCalendarService] Error response:', error.response.data);
      }
      console.warn('[GoogleCalendarService] Continuing with local database update despite Google Calendar API error');
    }
    
    // Update the event in our storage
    return storage.updateEvent(eventId, event);
  }

  async deleteEvent(eventId: number): Promise<boolean> {
    console.log('[GoogleCalendarService] Deleting event:', eventId);
    
    const existingEvent = await storage.getEvent(eventId);
    
    if (!existingEvent) {
      return false;
    }
    
    // Verify the event belongs to this user and is a Google event
    if (existingEvent.userId !== this.userId || existingEvent.calendarType !== 'google') {
      throw new Error('Not authorized to delete this event');
    }
    
    // Get the integration to use
    let integration;
    
    // If there's a calendarIntegrationId, verify we have access to that integration
    if (existingEvent.calendarIntegrationId) {
      integration = await storage.getCalendarIntegration(existingEvent.calendarIntegrationId);
      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
        throw new Error('Cannot delete event from this calendar integration');
      }
      
      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    }
    // If no calendarIntegrationId on the event, verify we're connected to any Google calendar
    else if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Google Calendar');
    }
    
    // If we have no external ID, we can't delete the Google Calendar event
    if (!existingEvent.externalId) {
      console.warn('[GoogleCalendarService] No external ID for event, only deleting from local storage');
      return storage.deleteEvent(eventId);
    }
    
    const target = integration ?? this.integration;
    if (!target) {
      throw new Error('Not authenticated with Google Calendar');
    }
    
    try {
      await this.removeRemoteEvent(target, existingEvent.externalId);
      console.log('[GoogleCalendarService] Event deleted successfully from Google Calendar');
    } catch (error: any) {
      console.error(
        '[GoogleCalendarService] Error deleting event from Google Calendar:',
        describeProviderError(error)
      );
      console.warn('[GoogleCalendarService] Continuing with local delete despite Google Calendar API error');
    }
    
    // Delete the event from our storage
    return storage.deleteEvent(eventId);
  }

  // Helper method to safely convert date strings from Google Calendar
  private safelyConvertToDate(dateValue: string | null | undefined): Date {
    if (!dateValue) {
      return new Date(); // Default to current date if no value provided
    }
    return new Date(dateValue);
  }
  
  async syncEvents(integrationId?: number): Promise<CalendarSyncResult> {
    let integration: CalendarIntegration | undefined;

    if (integrationId) {
      // If integrationId is provided, sync that specific integration
      integration = await storage.getCalendarIntegration(integrationId);

      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
        throw new Error('Invalid calendar integration ID');
      }

      if (!integration.isConnected) {
        throw new Error('Calendar is not connected');
      }
    } else {
      // Otherwise sync the current integration
      if (!await this.isAuthenticated()) {
        throw new Error('Not authenticated with Google Calendar');
      }
      integration = this.integration;
    }

    if (!integration) {
      throw new Error('No active Google Calendar integration');
    }
    const target = integration;

    // Set sync window to last 30 days and next 90 days
    const timeMin = new Date();
    timeMin.setDate(timeMin.getDate() - 30); // 30 days in the past

    const timeMax = new Date();
    timeMax.setDate(timeMax.getDate() + 90); // 90 days in the future

    try {
      // Every calendar ticked under "Check for conflicts" in Manage. The account's
      // own calendar when nothing has been chosen.
      const { conflictCalendarIds } = getCalendarSelection(target);
      console.log(
        `[GoogleCalendarService] Syncing integration ${target.id} - calendars: ${conflictCalendarIds.join(', ')}`
      );

      const googleEvents: any[] = [];
      let calendarsFetched = 0;

      for (const calendarId of conflictCalendarIds) {
        try {
          // Page through the whole window. events.list caps a page at 2500 items,
          // so a busy calendar silently lost everything past the first page when
          // only one request was made.
          let pageToken: string | undefined = undefined;
          do {
            const response: any = await this.call(target, calendar => calendar.events.list({
              calendarId,
              timeMin: timeMin.toISOString(),
              timeMax: timeMax.toISOString(),
              singleEvents: true,
              // Ask for cancelled instances too so deletions made in Google can
              // be mirrored instead of leaving a phantom event blocking availability.
              showDeleted: true,
              maxResults: 2500, // Google Calendar API limit
              pageToken
            }));

            googleEvents.push(...(response.data.items || []));
            pageToken = response.data.nextPageToken || undefined;
          } while (pageToken);
          calendarsFetched++;
        } catch (error) {
          // A calendar the user has since left or deleted must not stop the
          // others from syncing; its events fall out in the prune pass below.
          if (this.isNotFound(error) && conflictCalendarIds.length > 1) {
            console.warn(`[GoogleCalendarService] Calendar ${calendarId} is no longer available; skipping it`);
            continue;
          }
          throw error;
        }
      }

      if (calendarsFetched === 0) {
        throw new Error('None of the selected calendars could be read');
      }

      console.log(`[GoogleCalendarService] Found ${googleEvents.length} events in Google Calendar`);

      // Get existing events from our database
      const existingEvents = await storage.getEvents(this.userId, timeMin, timeMax);

      // Create a map of external IDs to existing events for quick lookup
      const existingEventMap = new Map<string, Event>();
      for (const event of existingEvents) {
        if (event.externalId && event.calendarType === 'google') {
          existingEventMap.set(event.externalId, event);
        }
      }

      // Events to create in our database (exist in Google but not in our DB)
      const eventsToCreate: InsertEvent[] = [];
      // External ids still present (and not cancelled) in Google, used below to
      // prune local copies of events that were deleted upstream.
      const seenExternalIds = new Set<string>();
      let updatedCount = 0;
      let cancelledCount = 0;

      // Process each Google Calendar event
      for (const googleEvent of googleEvents) {
        // Skip events without an ID or start/end times
        if (!googleEvent.id || !googleEvent.start || !googleEvent.end) {
          continue;
        }

        // A cancelled event is a deletion: leave it out of seenExternalIds so
        // the prune pass below removes any local copy.
        if (googleEvent.status === 'cancelled') {
          cancelledCount++;
          continue;
        }

        // The same meeting shows up once per selected calendar it sits on.
        if (seenExternalIds.has(googleEvent.id)) {
          continue;
        }
        seenExternalIds.add(googleEvent.id);

        const mapped = {
          title: googleEvent.summary || 'Untitled Event',
          description: googleEvent.description || '',
          startTime: this.safelyConvertToDate(googleEvent.start.dateTime || googleEvent.start.date),
          endTime: this.safelyConvertToDate(googleEvent.end.dateTime || googleEvent.end.date),
          location: googleEvent.location || '',
          timezone: googleEvent.start.timeZone || 'UTC',
          isAllDay: !googleEvent.start.dateTime
        };

        const existing = existingEventMap.get(googleEvent.id);

        if (!existing) {
          // Convert the Google Calendar event to our format
          const newEvent: InsertEvent = {
            userId: this.userId,
            calendarIntegrationId: target.id,
            calendarType: 'google',
            externalId: googleEvent.id,
            ...mapped
          };

          eventsToCreate.push(newEvent);
        } else if (
          // Mirror edits made in Google. Without this an event moved or renamed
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
            console.error('[GoogleCalendarService] Error updating event:', error);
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
          console.error('[GoogleCalendarService] Error creating event:', error);
        }
      }

      // Prune local events for this integration that no longer exist in Google.
      // Scoped to this integration and this sync window so locally-created and
      // other-provider events are never touched.
      let deletedCount = 0;
      for (const event of existingEvents) {
        if (
          event.calendarType === 'google' &&
          event.calendarIntegrationId === target.id &&
          event.externalId &&
          !seenExternalIds.has(event.externalId)
        ) {
          try {
            await storage.deleteEvent(event.id);
            deletedCount++;
          } catch (error: any) {
            console.error('[GoogleCalendarService] Error deleting stale event:', error);
          }
        }
      }

      console.log(
        `[GoogleCalendarService] Sync summary for integration ${target.id} - fetched: ${seenExternalIds.size}, ` +
        `created: ${createdCount}, updated: ${updatedCount}, removed: ${deletedCount}, ` +
        `cancelled upstream: ${cancelledCount}`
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
        `[GoogleCalendarService] Sync failed for integration ${target.id}:`,
        describeProviderError(error)
      );
      await recordSyncFailure(target.id, error);
      if (error instanceof ReconnectRequiredError) throw error;
      throw new Error(`Failed to sync events with Google Calendar: ${describeProviderError(error)}`);
    }
  }

  /** Lists the calendars in the connected Google account, for the Manage picker. */
  async listCalendars(integrationId: number): Promise<ProviderCalendar[]> {
    const integration = await storage.getCalendarIntegration(integrationId);
    if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
      throw new Error('Invalid calendar integration ID');
    }
    if (!integration.isConnected) {
      throw new Error('Calendar is not connected');
    }

    const items: calendar_v3.Schema$CalendarListEntry[] = [];
    let pageToken: string | undefined = undefined;
    do {
      const response: any = await this.call(integration, calendar =>
        calendar.calendarList.list({ maxResults: 250, pageToken })
      );
      items.push(...(response.data.items || []));
      pageToken = response.data.nextPageToken || undefined;
    } while (pageToken);

    return items
      .filter(item => !!item.id && !item.deleted)
      .map(item => ({
        id: item.id as string,
        name: item.summaryOverride || item.summary || (item.id as string),
        primary: !!item.primary,
        canWrite: item.accessRole === 'owner' || item.accessRole === 'writer',
      }));
  }

  /**
   * Revokes the Google grant and destroys our copy of the tokens.
   *
   * Disconnecting used to only flip a flag, leaving a live refresh token both in
   * our database and in the user's Google account permissions.
   */
  private async revokeAndClear(integration: CalendarIntegration): Promise<void> {
    const token = integration.refreshToken || integration.accessToken;
    if (token) {
      // Best effort: never block the disconnect the user asked for.
      await revokeGoogleToken(token).catch(() => false);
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
      if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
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
