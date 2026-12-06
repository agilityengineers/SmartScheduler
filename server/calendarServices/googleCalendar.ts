import { Event, InsertEvent, CalendarIntegration } from '@shared/schema';
import { storage } from '../storage';
import { 
  createGoogleOAuth2Client, 
  generateGoogleAuthUrl, 
  getGoogleTokens,
  refreshGoogleAccessToken,
  revokeGoogleToken
} from '../utils/oauthUtils';
import { google } from 'googleapis';
import * as crypto from 'crypto';
import { fromZonedTime } from 'date-fns-tz';
import { markCalendarDisconnected } from '../utils/calendarDisconnectNotifier';
import { CalendarAuthError, isCalendarAuthError, looksLikeAuthFailure, describeProviderError } from './errors';

/** A busy block read straight from the provider, in UTC. */
export interface BusyInterval {
  start: Date;
  end: Date;
}

// The two places this service talks to Google. Kept behind one object so the
// availability tests can stand in a calendar with known busy blocks instead of
// needing a live Google account.
export const googleApi = {
  calendarFor(auth: any): any {
    return google.calendar({ version: 'v3', auth });
  },
  refreshAccessToken(refreshToken: string): Promise<any> {
    return refreshGoogleAccessToken(refreshToken);
  },
};

export class GoogleCalendarService {
  private userId: number;
  private integration: CalendarIntegration | undefined;

  constructor(userId: number) {
    this.userId = userId;
  }

  async initialize(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      // If integrationId is provided, initialize that specific integration
      this.integration = await storage.getCalendarIntegration(integrationId);
      return !!this.integration && 
             this.integration.userId === this.userId && 
             this.integration.type === 'google' && 
             !!this.integration.isConnected;
    } else {
      // Default to the primary integration
      const integrations = await storage.getCalendarIntegrations(this.userId);
      this.integration = integrations.find(i => i.type === 'google' && i.isPrimary);
      
      // If no primary found, try to use any google integration
      if (!this.integration) {
        this.integration = integrations.find(i => i.type === 'google');
      }
      
      return !!this.integration && !!this.integration.isConnected;
    }
  }

  async isAuthenticated(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      // Check if the specific integration is authenticated
      const integration = await storage.getCalendarIntegration(integrationId);
      return !!integration && 
             integration.userId === this.userId && 
             integration.type === 'google' && 
             !!integration.isConnected;
    }
    
    // Otherwise check the current integration
    if (!this.integration) {
      await this.initialize();
    }
    
    // Check if token needs to be refreshed
    if (this.integration && this.integration.isConnected) {
      if (this.integration.expiresAt && new Date(this.integration.expiresAt) < new Date()) {
        try {
          // Token has expired, refresh it
          if (this.integration.refreshToken) {
            const credentials = await refreshGoogleAccessToken(this.integration.refreshToken);
            
            // Update the integration with new tokens
            if (credentials.access_token) {
              await storage.updateCalendarIntegration(this.integration.id, {
                accessToken: credentials.access_token,
                refreshToken: credentials.refresh_token || this.integration.refreshToken,
                expiresAt: new Date(credentials.expiry_date || Date.now() + 3600 * 1000)
              });
            }
          } else {
            // No refresh token available; mark disconnected and notify the user.
            await markCalendarDisconnected(this.integration, 'no refresh token available');
            return false;
          }
        } catch (error) {
          console.error('Failed to refresh Google token:', error);
          // Can't refresh (token revoked/expired); mark disconnected and notify
          // the user so calendar sync doesn't fail silently.
          await markCalendarDisconnected(this.integration, 'authorization expired or was revoked');
          return false;
        }
      }
    }
    
    return !!this.integration && !!this.integration.isConnected;
  }

  async getAuthUrl(originDomain?: string): Promise<string> {
    return generateGoogleAuthUrl(undefined, originDomain);
  }

  async handleAuthCallback(code: string, calendarId: string = 'primary', name: string = 'Google Calendar', originDomain?: string): Promise<CalendarIntegration> {
    // Exchange the authorization code for tokens
    const tokens = await getGoogleTokens(code, originDomain);
    
    // Determine when the token expires
    const expiresAt = new Date(tokens.expiry_date || Date.now() + 3600 * 1000);
    
    // Get the access token and refresh token
    const accessToken = tokens.access_token || '';
    const refreshToken = tokens.refresh_token || '';
    
    // Get calendar name and ID if not provided
    if (calendarId === 'primary' || !name) {
      try {
        // Initialize the OAuth2 client with the tokens
        const oauth2Client = createGoogleOAuth2Client();
        oauth2Client.setCredentials(tokens);
        
        // Create Calendar client
        const calendar = googleApi.calendarFor(oauth2Client);
        
        // Get calendar list to find the primary calendar
        const calendarList = await calendar.calendarList.list();
        
        if (calendarList.data.items && calendarList.data.items.length > 0) {
          const primaryCalendar = calendarList.data.items.find((c: any) => c.primary) || calendarList.data.items[0];
          
          if (primaryCalendar) {
            calendarId = primaryCalendar.id || 'primary';
            name = name || primaryCalendar.summary || 'Google Calendar';
          }
        }
      } catch (error) {
        console.error('Error fetching Google calendar details:', error);
        // Continue with default values if there was an error
      }
    }

    const fields = {
      userId: this.userId,
      type: 'google',
      name: name,
      accessToken,
      // Google only returns a refresh token on the first consent for a client.
      // Never overwrite a stored one with an empty value on reconnect, or the
      // integration silently loses the ability to refresh.
      ...(refreshToken ? { refreshToken } : {}),
      expiresAt,
      calendarId: calendarId,
      isConnected: true,
      // A fresh grant clears any earlier sync failure. `lastSynced` is left
      // alone: it is only ever set by a sync that actually completed (the
      // callback route starts one straight after this).
      status: 'ok',
      error: null,
      syncFailureCount: 0,
    };

    // Reconnecting the same Google calendar used to append a new row each time,
    // leaving the user with a pile of duplicate calendar cards. Reuse the row
    // for this calendar id when one already exists.
    const existing = (await storage.getCalendarIntegrations(this.userId))
      .filter(i => i.type === 'google');
    const match = existing.find(i => i.calendarId === calendarId);

    let integration: CalendarIntegration | undefined;
    if (match) {
      console.log(`[GoogleCalendarService] Reconnecting existing integration ${match.id} (${calendarId})`);
      integration = await storage.updateCalendarIntegration(match.id, fields as any);
    } else {
      integration = await storage.createCalendarIntegration({ ...fields, refreshToken, isPrimary: false } as any);
    }

    // Return the non-null integration or throw an error
    if (!integration) {
      throw new Error('Failed to create calendar integration');
    }

    this.integration = integration;
    return integration;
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
    
    // Create OAuth2 client with the integration's credentials
    const oauth2Client = createGoogleOAuth2Client();
    
    // Check if token needs refreshing
    if (integration.expiresAt && new Date(integration.expiresAt) < new Date()) {
      console.log('[GoogleCalendarService] Token expired, refreshing...');
      try {
        if (!integration.refreshToken) {
          throw new Error('No refresh token available');
        }
        
        const credentials = await refreshGoogleAccessToken(integration.refreshToken);
        
        // Update the integration with new tokens
        if (credentials.access_token) {
          await storage.updateCalendarIntegration(integration.id, {
            accessToken: credentials.access_token,
            refreshToken: credentials.refresh_token || integration.refreshToken,
            expiresAt: new Date(credentials.expiry_date || Date.now() + 3600 * 1000)
          });
          
          // Update the integration object too
          integration.accessToken = credentials.access_token;
          if (credentials.refresh_token) {
            integration.refreshToken = credentials.refresh_token;
          }
          integration.expiresAt = new Date(credentials.expiry_date || Date.now() + 3600 * 1000);
        }
      } catch (error) {
        console.error('[GoogleCalendarService] Error refreshing token:', error);
        throw new Error('Failed to refresh Google Calendar token');
      }
    }
    
    // Set credentials from the integration
    oauth2Client.setCredentials({
      access_token: integration.accessToken,
      refresh_token: integration.refreshToken,
      expiry_date: integration.expiresAt ? integration.expiresAt.getTime() : undefined
    });
    
    // Create Calendar client
    const calendar = googleApi.calendarFor(oauth2Client);
    
    // Prepare the event for Google Calendar API
    const calendarId = integration.calendarId || 'primary';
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
    
    console.log('[GoogleCalendarService] Creating event in Google Calendar:', JSON.stringify(googleEvent, null, 2));
    
    try {
      // Call the Google Calendar API to create the event
      const response = await calendar.events.insert({
        calendarId,
        requestBody: googleEvent,
        conferenceDataVersion: (options.createMeetLink || event.meetingUrl) ? 1 : 0,
        sendUpdates: options.sendUpdates
      });
      
      console.log('[GoogleCalendarService] Event created successfully with ID:', response.data.id);
      
      // Get the Google Calendar event ID
      const externalId = response.data.id;

      // When Google minted a Meet conference, carry the link back on the stored
      // event so callers (and confirmation emails) can use it.
      let meetingUrl = event.meetingUrl;
      if (options.createMeetLink) {
        const generated =
          response.data.hangoutLink ||
          response.data.conferenceData?.entryPoints?.find((ep: any) => ep.entryPointType === 'video')?.uri;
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
      console.error('[GoogleCalendarService] Error creating event in Google Calendar:', error);
      if (error.response) {
        console.error('[GoogleCalendarService] Error response:', error.response.data);
      }
      throw new Error('Failed to create event in Google Calendar');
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
    
    // Create OAuth2 client with the integration's credentials
    const oauth2Client = createGoogleOAuth2Client();
    
    // Check if token needs refreshing
    if (integration && integration.expiresAt && new Date(integration.expiresAt) < new Date()) {
      console.log('[GoogleCalendarService] Token expired, refreshing...');
      try {
        if (!integration.refreshToken) {
          throw new Error('No refresh token available');
        }
        
        const credentials = await refreshGoogleAccessToken(integration.refreshToken);
        
        // Update the integration with new tokens
        if (credentials.access_token) {
          await storage.updateCalendarIntegration(integration.id, {
            accessToken: credentials.access_token,
            refreshToken: credentials.refresh_token || integration.refreshToken,
            expiresAt: new Date(credentials.expiry_date || Date.now() + 3600 * 1000)
          });
          
          // Update the integration object too
          integration.accessToken = credentials.access_token;
          if (credentials.refresh_token) {
            integration.refreshToken = credentials.refresh_token;
          }
          integration.expiresAt = new Date(credentials.expiry_date || Date.now() + 3600 * 1000);
        }
      } catch (error) {
        console.error('[GoogleCalendarService] Error refreshing token:', error);
        throw new Error('Failed to refresh Google Calendar token');
      }
    }
    
    // Set credentials from the integration
    if (integration) {
      oauth2Client.setCredentials({
        access_token: integration.accessToken,
        refresh_token: integration.refreshToken,
        expiry_date: integration.expiresAt ? integration.expiresAt.getTime() : undefined
      });
    }
    
    // Create Calendar client
    const calendar = googleApi.calendarFor(oauth2Client);
    
    // Prepare the event for Google Calendar API
    const calendarId = integration ? (integration.calendarId || 'primary') : 'primary';
    console.log('[GoogleCalendarService] Using calendar ID:', calendarId);
    
    try {
      // First get the current event from Google Calendar
      const response = await calendar.events.get({
        calendarId,
        eventId: existingEvent.externalId
      });
      
      const googleEvent = response.data;
      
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
      const updateResponse = await calendar.events.update({
        calendarId,
        eventId: existingEvent.externalId,
        requestBody: googleEvent
      });
      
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
    
    // Create OAuth2 client with the integration's credentials
    const oauth2Client = createGoogleOAuth2Client();
    
    // Check if token needs refreshing
    if (integration && integration.expiresAt && new Date(integration.expiresAt) < new Date()) {
      console.log('[GoogleCalendarService] Token expired, refreshing...');
      try {
        if (!integration.refreshToken) {
          throw new Error('No refresh token available');
        }
        
        const credentials = await refreshGoogleAccessToken(integration.refreshToken);
        
        // Update the integration with new tokens
        if (credentials.access_token) {
          await storage.updateCalendarIntegration(integration.id, {
            accessToken: credentials.access_token,
            refreshToken: credentials.refresh_token || integration.refreshToken,
            expiresAt: new Date(credentials.expiry_date || Date.now() + 3600 * 1000)
          });
          
          // Update the integration object too
          integration.accessToken = credentials.access_token;
          if (credentials.refresh_token) {
            integration.refreshToken = credentials.refresh_token;
          }
          integration.expiresAt = new Date(credentials.expiry_date || Date.now() + 3600 * 1000);
        }
      } catch (error) {
        console.error('[GoogleCalendarService] Error refreshing token:', error);
        throw new Error('Failed to refresh Google Calendar token');
      }
    }
    
    // Set credentials from the integration
    if (integration) {
      oauth2Client.setCredentials({
        access_token: integration.accessToken,
        refresh_token: integration.refreshToken,
        expiry_date: integration.expiresAt ? integration.expiresAt.getTime() : undefined
      });
    }
    
    // Create Calendar client
    const calendar = googleApi.calendarFor(oauth2Client);
    
    // Prepare the event for Google Calendar API
    const calendarId = integration ? (integration.calendarId || 'primary') : 'primary';
    console.log('[GoogleCalendarService] Using calendar ID:', calendarId);
    
    try {
      // Call the Google Calendar API to delete the event
      await calendar.events.delete({
        calendarId,
        eventId: existingEvent.externalId
      });
      
      console.log('[GoogleCalendarService] Event deleted successfully from Google Calendar');
    } catch (error: any) {
      console.error('[GoogleCalendarService] Error deleting event from Google Calendar:', error);
      if (error.response) {
        console.error('[GoogleCalendarService] Error response:', error.response.data);
      }
      console.warn('[GoogleCalendarService] Continuing with local delete despite Google Calendar API error');
    }
    
    // Delete the event from our storage
    return storage.deleteEvent(eventId);
  }

  /**
   * Loads one of this user's Google integrations and returns an authorized
   * Calendar client for it, refreshing the access token first when it has
   * expired.
   *
   * Always works on the integration it was asked for. Sync used to check
   * authentication against the user's *primary* Google row and then sync a
   * different one, so a stale duplicate row could block (or vouch for) a
   * healthy one.
   *
   * Throws CalendarAuthError when the grant is dead and only a reconnect will
   * fix it.
   */
  private async authorize(integrationId: number): Promise<{ integration: CalendarIntegration; calendar: any; calendarId: string }> {
    const integration = await storage.getCalendarIntegration(integrationId);

    if (!integration || integration.userId !== this.userId || integration.type !== 'google') {
      throw new Error('Invalid calendar integration ID');
    }
    if (!integration.isConnected) {
      throw new Error('Calendar is not connected');
    }
    if (!integration.accessToken && !integration.refreshToken) {
      throw new CalendarAuthError('No Google credentials are stored for this calendar. Reconnect it.');
    }

    const expired = !integration.accessToken ||
      (integration.expiresAt && new Date(integration.expiresAt) < new Date());

    if (expired) {
      if (!integration.refreshToken) {
        throw new CalendarAuthError(
          'Google access expired and no refresh token is stored. Reconnect the calendar.'
        );
      }
      try {
        const credentials = await googleApi.refreshAccessToken(integration.refreshToken);
        if (credentials?.access_token) {
          const expiresAt = new Date(credentials.expiry_date || Date.now() + 3600 * 1000);
          await storage.updateCalendarIntegration(integration.id, {
            accessToken: credentials.access_token,
            refreshToken: credentials.refresh_token || integration.refreshToken,
            expiresAt
          });
          integration.accessToken = credentials.access_token;
          if (credentials.refresh_token) integration.refreshToken = credentials.refresh_token;
          integration.expiresAt = expiresAt;
        }
      } catch (error) {
        console.error('[GoogleCalendarService] Error refreshing token:', describeProviderError(error));
        if (looksLikeAuthFailure(error)) {
          throw new CalendarAuthError(
            `Google no longer accepts this connection (${describeProviderError(error)}). Reconnect the calendar.`,
            error
          );
        }
        throw new Error(`Could not refresh the Google access token: ${describeProviderError(error)}`);
      }
    }

    const oauth2Client = createGoogleOAuth2Client();
    oauth2Client.setCredentials({
      access_token: integration.accessToken,
      refresh_token: integration.refreshToken,
      expiry_date: integration.expiresAt ? new Date(integration.expiresAt).getTime() : undefined
    });

    return {
      integration,
      calendar: googleApi.calendarFor(oauth2Client),
      calendarId: integration.calendarId || 'primary'
    };
  }

  /** Normalises whatever a Google call threw into a typed, readable error. */
  private toProviderError(action: string, error: unknown): Error {
    if (isCalendarAuthError(error)) return error;
    if (looksLikeAuthFailure(error)) {
      return new CalendarAuthError(
        `Google rejected the stored credentials (${describeProviderError(error)}). Reconnect the calendar.`,
        error
      );
    }
    return new Error(`${action}: ${describeProviderError(error)}`);
  }

  /**
   * Reads the busy blocks for one integration directly from Google for the
   * given window. This is what availability and the booking conflict check
   * use, so they no longer depend on the local mirror being fresh.
   *
   * Uses events.list rather than freebusy.query on purpose: the app only holds
   * the calendar.events scope, which freebusy.query does not accept. The same
   * rules Google applies to free/busy are applied here - cancelled events,
   * events marked "Free", and invitations the owner declined do not block.
   */
  async getBusyIntervals(integrationId: number, timeMin: Date, timeMax: Date): Promise<BusyInterval[]> {
    const { calendar, calendarId } = await this.authorize(integrationId);

    try {
      const busy: BusyInterval[] = [];
      let pageToken: string | undefined = undefined;

      do {
        const response: any = await calendar.events.list({
          calendarId,
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          singleEvents: true,
          showDeleted: false,
          maxResults: 2500,
          pageToken
        });

        const calendarTimeZone: string = response.data.timeZone || 'UTC';

        for (const item of response.data.items || []) {
          if (!item.start || !item.end) continue;
          if (item.status === 'cancelled') continue;
          if (item.transparency === 'transparent') continue;
          const self = (item.attendees || []).find((a: any) => a.self);
          if (self && self.responseStatus === 'declined') continue;

          // All-day events carry a bare date. It means midnight-to-midnight in
          // the calendar's own timezone, not in UTC.
          const start = item.start.dateTime
            ? new Date(item.start.dateTime)
            : fromZonedTime(`${item.start.date}T00:00:00`, item.start.timeZone || calendarTimeZone);
          const end = item.end.dateTime
            ? new Date(item.end.dateTime)
            : fromZonedTime(`${item.end.date}T00:00:00`, item.end.timeZone || calendarTimeZone);

          if (isNaN(start.getTime()) || isNaN(end.getTime())) continue;
          busy.push({ start, end });
        }

        pageToken = response.data.nextPageToken || undefined;
      } while (pageToken);

      return busy;
    } catch (error) {
      throw this.toProviderError('Could not read busy times from Google Calendar', error);
    }
  }

  // Helper method to safely convert date strings from Google Calendar
  private safelyConvertToDate(dateValue: string | null | undefined): Date {
    if (!dateValue) {
      return new Date(); // Default to current date if no value provided
    }
    return new Date(dateValue);
  }
  
  async syncEvents(integrationId?: number): Promise<void> {
    console.log('[GoogleCalendarService] Syncing events with Google Calendar');

    // With no id, fall back to the user's default Google integration.
    let targetId = integrationId;
    if (!targetId) {
      if (!await this.isAuthenticated()) {
        throw new Error('Not authenticated with Google Calendar');
      }
      if (!this.integration) {
        throw new Error('No active Google Calendar integration');
      }
      targetId = this.integration.id;
    }

    const { integration, calendar, calendarId } = await this.authorize(targetId);
    console.log('[GoogleCalendarService] Using calendar ID:', calendarId);
    
    // Set sync window to last 30 days and next 90 days
    const timeMin = new Date();
    timeMin.setDate(timeMin.getDate() - 30); // 30 days in the past
    
    const timeMax = new Date();
    timeMax.setDate(timeMax.getDate() + 90); // 90 days in the future
    
    try {
      // Page through the whole window. events.list caps a page at 2500 items, so
      // a busy calendar silently lost everything past the first page when only
      // one request was made.
      const googleEvents: any[] = [];
      let pageToken: string | undefined = undefined;
      let cancelledCount = 0;

      do {
        const response: any = await calendar.events.list({
          calendarId,
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          singleEvents: true,
          // Ask for cancelled instances too so deletions made in Google can be
          // mirrored instead of leaving a phantom event blocking availability.
          showDeleted: true,
          maxResults: 2500, // Google Calendar API limit
          pageToken
        });

        googleEvents.push(...(response.data.items || []));
        pageToken = response.data.nextPageToken || undefined;
      } while (pageToken);

      console.log(`[GoogleCalendarService] Found ${googleEvents.length} events in Google Calendar`);
      
      // Get existing events from our database
      const existingEvents = await storage.getEvents(this.userId, timeMin, timeMax);
      console.log(`[GoogleCalendarService] Found ${existingEvents.length} events in local database`);
      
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
            calendarIntegrationId: integration.id,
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
      if (eventsToCreate.length > 0) {
        console.log(`[GoogleCalendarService] Creating ${eventsToCreate.length} new events in local database`);
        for (const event of eventsToCreate) {
          try {
            await storage.createEvent(event);
          } catch (error: any) {
            console.error('[GoogleCalendarService] Error creating event:', error);
          }
        }
      }

      // Prune local events for this integration that no longer exist in Google.
      // Scoped to this integration and this sync window so locally-created and
      // other-provider events are never touched.
      let deletedCount = 0;
      for (const event of existingEvents) {
        if (
          event.calendarType === 'google' &&
          event.calendarIntegrationId === integration.id &&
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
        `[GoogleCalendarService] Sync summary - created: ${eventsToCreate.length}, ` +
        `updated: ${updatedCount}, removed: ${deletedCount}, cancelled upstream: ${cancelledCount}`
      );
      
      // Update the last synced timestamp
      await storage.updateCalendarIntegration(integration.id, {
        lastSynced: new Date()
      });
      
      console.log('[GoogleCalendarService] Sync completed successfully');
    } catch (error: any) {
      console.error('[GoogleCalendarService] Error syncing events with Google Calendar:', describeProviderError(error));
      // Keep the cause. This used to be flattened to "Failed to sync events",
      // which is why a dead grant looked the same as a network blip and was
      // retried forever behind a card that still said "Connected".
      throw this.toProviderError('Failed to sync events with Google Calendar', error);
    }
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
      // A deliberate disconnect is not a calendar waiting to be reconnected.
      status: null,
      error: null,
      syncFailureCount: 0,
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
