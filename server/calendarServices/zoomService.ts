import { CalendarIntegration, Event, InsertEvent } from '@shared/schema';
import { storage } from '../storage';
import axios from 'axios';
import { revokeZoomToken } from '../utils/oauthUtils';
import {
  IntegrationStatus,
  ReconnectRequiredError,
  ensureFreshAccessToken,
  withIntegrationAuth,
  recordSyncSuccess,
  recordSyncFailure,
  describeProviderError,
} from '../utils/integrationTokens';

export class ZoomService {
  private userId: number;
  private integration: CalendarIntegration | undefined;
  
  constructor(userId: number) {
    this.userId = userId;
  }
  
  async initialize(integrationId?: number): Promise<boolean> {
    if (integrationId) {
      const integration = await storage.getCalendarIntegration(integrationId);
      this.integration =
        integration && integration.userId === this.userId && integration.type === 'zoom'
          ? integration
          : undefined;
    } else {
      // Prefer a connection that works: the primary, then any connected one.
      const rows = (await storage.getCalendarIntegrations(this.userId)).filter(i => i.type === 'zoom');
      this.integration =
        rows.find(i => i.isPrimary && i.isConnected) ||
        rows.find(i => i.isConnected) ||
        rows[0];
    }

    return this.isAuthenticated();
  }

  /**
   * True when Zoom is connected and holds a usable access token, refreshing it
   * first if it has expired. A dead grant (Zoom refresh tokens lapse after 90
   * days without use) is recorded on the row as reconnect_required with the
   * reason, rather than the row just quietly flipping to disconnected.
   */
  async isAuthenticated(integrationId?: number): Promise<boolean> {
    if (integrationId && integrationId !== this.integration?.id) {
      return this.initialize(integrationId);
    }

    if (!this.integration?.isConnected) {
      return false;
    }

    try {
      this.integration = await ensureFreshAccessToken(this.integration);
      return !!this.integration.accessToken;
    } catch (error) {
      console.error(
        `[ZoomService] Integration ${this.integration.id} is not usable:`,
        error instanceof Error ? error.message : error
      );
      return false;
    }
  }

  /**
   * Proves the connection end to end: refreshes the token if needed and reads
   * the Zoom profile. Used by "Test connection" and by the keep-alive that stops
   * an idle connection's refresh token from lapsing.
   */
  async verifyConnection(integrationId?: number): Promise<{ email: string | null }> {
    if (integrationId) {
      await this.initialize(integrationId);
    } else if (!this.integration) {
      await this.initialize();
    }
    const integration = this.integration;
    if (!integration || !integration.isConnected) {
      throw new Error('Zoom is not connected');
    }

    try {
      const me = await withIntegrationAuth(integration, fresh =>
        axios.get('https://api.zoom.us/v2/users/me', {
          headers: { 'Authorization': `Bearer ${fresh.accessToken}`, 'Content-Type': 'application/json' }
        })
      );
      await recordSyncSuccess(integration.id);
      return { email: me.data?.email || null };
    } catch (error) {
      await recordSyncFailure(integration.id, error);
      if (error instanceof ReconnectRequiredError) throw error;
      throw new Error(`Zoom did not accept the connection: ${describeProviderError(error)}`);
    }
  }

  private getAccessToken(): string {
    if (!this.integration?.accessToken) {
      throw new Error('Zoom integration not found or not authenticated');
    }
    return this.integration.accessToken;
  }
  
  async validateMeetingId(meetingId: string): Promise<boolean> {
    try {
      const token = this.getAccessToken();
      
      const response = await axios.get(
        `https://api.zoom.us/v2/meetings/${meetingId}`,
        {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        }
      );
      
      return response.status === 200;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        console.log(`Meeting ID ${meetingId} not found in Zoom`);
      } else {
        console.error(`Error validating Zoom meeting ID ${meetingId}:`, error);
      }
      return false;
    }
  }
  
  async handleAuthCallback(code: string, name: string = 'Zoom Integration', originDomain?: string): Promise<CalendarIntegration> {
    const { getZoomTokens } = await import('../utils/oauthUtils');
    const tokens = await getZoomTokens(code, originDomain);

    const expiresAt = new Date(tokens.expiry_date);

    // Identify the Zoom account we just connected. The deauthorization webhook
    // identifies users by Zoom user id, not by ours, so without this we have no
    // way to map an app_deauthorized event back to an integration row. It is
    // also the key we dedupe on below.
    let zoomUserId: string | null = null;
    let metadata: Record<string, unknown> | null = null;
    try {
      const me = await axios.get('https://api.zoom.us/v2/users/me', {
        headers: {
          'Authorization': `Bearer ${tokens.access_token}`,
          'Content-Type': 'application/json'
        }
      });
      zoomUserId = me.data?.id || null;
      metadata = {
        zoomUserId,
        zoomAccountId: me.data?.account_id || null,
        zoomEmail: me.data?.email || null,
      };
      if (me.data?.email) {
        name = `Zoom (${me.data.email})`;
      }
    } catch (err) {
      console.error('[ZoomService] Could not read the Zoom profile after connecting:', err);
      // Continue: a usable integration without account metadata beats failing
      // the whole connection.
    }

    const fields = {
      userId: this.userId,
      type: 'zoom',
      name,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || null,
      expiresAt,
      calendarId: zoomUserId,
      metadata,
      lastSynced: new Date(),
      isConnected: true,
      status: IntegrationStatus.ACTIVE,
      error: null,
      webhookUrl: null,
      apiKey: null
    };

    // Reconnecting used to add a second row every time, leaving the user with a
    // pile of duplicate "Zoom Integration" cards. Reuse the existing row for the
    // same Zoom account (or any prior Zoom row, when we could not identify it).
    const existing = (await storage.getCalendarIntegrations(this.userId)).filter(i => i.type === 'zoom');
    const match = zoomUserId
      ? existing.find(i => i.calendarId === zoomUserId) || existing.find(i => !i.calendarId)
      : existing[0];

    let integration: CalendarIntegration | undefined;
    if (match) {
      console.log(`[ZoomService] Reconnecting existing Zoom integration ${match.id}`);
      integration = await storage.updateCalendarIntegration(match.id, fields as any);
    } else {
      const created = await storage.createCalendarIntegration({ ...fields, isPrimary: false } as any);
      // status is not part of the insert shape; set it explicitly.
      integration = await storage.updateCalendarIntegration(created.id, {
        status: fields.status, error: null,
      }) ?? created;
    }

    if (!integration) {
      throw new Error('Failed to save the Zoom integration');
    }

    this.integration = integration;
    return integration;
  }
  
  async createMeeting(event: Event): Promise<string> {
    if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Zoom');
    }
    
    try {
      const token = this.getAccessToken();
      
      const response = await axios.post(
        'https://api.zoom.us/v2/users/me/meetings',
        {
          topic: event.title,
          type: 2,
          start_time: event.startTime.toISOString(),
          duration: Math.ceil((event.endTime.getTime() - event.startTime.getTime()) / (60 * 1000)),
          timezone: event.timezone || 'UTC',
          agenda: event.description || '',
          settings: {
            host_video: true,
            participant_video: true,
            join_before_host: true,
            auto_recording: 'none'
          }
        },
        {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        }
      );
      
      if (!response.data.join_url) {
        throw new Error('Zoom API returned a response without a join_url');
      }
      
      return response.data.join_url;
    } catch (error) {
      console.error('Error creating Zoom meeting', error);
      
      try {
        const token = this.getAccessToken();
        const userResponse = await axios.get(
          'https://api.zoom.us/v2/users/me',
          {
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            }
          }
        );
        
        if (userResponse.data && userResponse.data.pmi) {
          const pmi = userResponse.data.pmi;
          // NOTE: this is the host's *personal* room, not a meeting dedicated to
          // this booking. Two bookings that fall back here share one room.
          console.warn(
            `[ZoomService] Meeting creation failed for "${event.title}"; falling back to the ` +
            `host's Personal Meeting ID (${pmi}). This room is shared across all bookings that ` +
            `hit this fallback - investigate the creation failure above.`
          );
          return `https://zoom.us/j/${pmi}`;
        }
      } catch (fallbackError) {
        console.error('Fallback to PMI also failed:', fallbackError);
      }
      
      throw new Error('Failed to create Zoom meeting: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  
  async updateMeeting(event: Event): Promise<string> {
    if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Zoom');
    }
    
    try {
      if (!event.meetingUrl) {
        return await this.createMeeting(event);
      }
      
      const token = this.getAccessToken();
      
      const meetingId = event.meetingUrl.match(/\/j\/(\d+)/)?.[1];
      if (!meetingId) throw new Error('Invalid meeting URL');
      
      if (!await this.validateMeetingId(meetingId)) {
        return await this.createMeeting(event);
      }
      
      await axios.patch(
        `https://api.zoom.us/v2/meetings/${meetingId}`,
        {
          topic: event.title,
          start_time: event.startTime.toISOString(),
          duration: Math.ceil((event.endTime.getTime() - event.startTime.getTime()) / (60 * 1000)),
          timezone: event.timezone || 'UTC',
          agenda: event.description || ''
        },
        {
          headers: {
            'Authorization': `Bearer ${token}`,
            'Content-Type': 'application/json'
          }
        }
      );
      
      return event.meetingUrl;
    } catch (error) {
      console.error('Error updating Zoom meeting', error);
      if (error instanceof Error && error.message.includes('Invalid meeting URL')) {
        return await this.createMeeting(event);
      }
      throw new Error('Failed to update Zoom meeting: ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  
  async deleteMeeting(meetingUrl: string): Promise<boolean> {
    if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Zoom');
    }
    
    try {
      const token = this.getAccessToken();
      
      const meetingId = meetingUrl.match(/\/j\/(\d+)/)?.[1];
      if (!meetingId) throw new Error('Invalid meeting URL');
      
      if (!await this.validateMeetingId(meetingId)) {
        return true;
      }
      
      try {
        await axios.delete(
          `https://api.zoom.us/v2/meetings/${meetingId}`,
          {
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            }
          }
        );
        
        return true;
      } catch (deleteError) {
        if (axios.isAxiosError(deleteError) && 
            deleteError.response?.status === 400 && 
            deleteError.response?.data?.message?.includes('PMI')) {
          return true;
        }
        throw deleteError;
      }
    } catch (error) {
      console.error('Error deleting Zoom meeting', error);
      
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        return true;
      }
      
      return false;
    }
  }
  
  async disconnect(integrationId?: number): Promise<boolean> {
    // Load the row directly rather than through initialize(): that would try to
    // refresh an expired token (and email the user about it) on the way out.
    if (integrationId && integrationId !== this.integration?.id) {
      const row = await storage.getCalendarIntegration(integrationId);
      this.integration = row && row.userId === this.userId && row.type === 'zoom' ? row : undefined;
    }

    if (!this.integration) {
      return false;
    }

    // Revoke the grant at Zoom before dropping our row, so disconnecting really
    // ends the app's access instead of just forgetting the token locally.
    const token = this.integration.accessToken;
    if (token) {
      await revokeZoomToken(token).catch(() => false);
    }

    return storage.deleteCalendarIntegration(this.integration.id);
  }
  
  async validateMeetingUrl(meetingUrl: string): Promise<boolean> {
    if (!await this.isAuthenticated()) {
      throw new Error('Not authenticated with Zoom');
    }
    
    try {
      const meetingId = meetingUrl.match(/\/j\/(\d+)/)?.[1];
      if (!meetingId) {
        return false;
      }
      
      return await this.validateMeetingId(meetingId);
    } catch (error) {
      console.error(`Error validating Zoom meeting URL ${meetingUrl}:`, error);
      return false;
    }
  }
}

export const zoomService = (userId: number) => new ZoomService(userId);
