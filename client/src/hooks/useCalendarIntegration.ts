import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { CalendarIntegration } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";

/**
 * A row as GET /api/integrations returns it: the stored integration without its
 * tokens, plus what the server worked out about the connection.
 */
export type IntegrationSummary = Omit<CalendarIntegration, 'accessToken' | 'refreshToken'> & {
  /** The provider stopped honouring this connection; the user has to sign in again. */
  needsReconnect?: boolean;
  /** The account that was signed in, when the provider told us. */
  accountEmail?: string | null;
};

export type OAuthProvider = 'google' | 'outlook' | 'zoom';
export type ManageableIntegrationType = OAuthProvider | 'ical' | 'icloud';

/** One calendar inside a connected Google or Outlook account. */
export interface ProviderCalendar {
  id: string;
  name: string;
  primary: boolean;
  canWrite: boolean;
}

export interface IntegrationCalendars {
  accountEmail: string | null;
  calendars: ProviderCalendar[];
  conflictCalendarIds: string[];
  writeCalendarId: string | null;
}

export function useCalendarIntegrations() {
  return useQuery<IntegrationSummary[]>({
    queryKey: ['/api/integrations'],
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
}

export function useCalendarIntegrationsByType(type: 'google' | 'outlook' | 'ical' | 'icloud') {
  const result = useQuery({
    queryKey: ['/api/integrations'],
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
  
  const { data } = result;
  
  // Filter by type if we have data
  const filteredData = data ? 
    (data as CalendarIntegration[]).filter(integration => integration.type === type) : 
    [];
  
  return {
    ...result,
    data: filteredData
  };
}

// Hook to get a specific calendar integration by ID
export function useCalendarIntegration(id: number) {
  const result = useQuery({
    queryKey: ['/api/integrations'],
    staleTime: 1000 * 60 * 5, // 5 minutes
  });
  
  const { data } = result;
  
  // Find the specific integration if we have data
  const integration = data ? 
    (data as CalendarIntegration[]).find(integration => integration.id === id) : 
    undefined;
  
  return {
    ...result,
    data: integration
  };
}

// Requests an OAuth authorization URL and fails loudly when the server cannot
// produce one. Previously a non-OK response was parsed as if it were success, so
// a misconfigured server (missing GOOGLE_CLIENT_ID, expired session) left
// `authUrl` undefined and the Connect button silently did nothing.
async function fetchAuthUrl(provider: OAuthProvider, calendarName?: string) {
  const url = calendarName
    ? `/api/integrations/${provider}/auth?name=${encodeURIComponent(calendarName)}`
    : `/api/integrations/${provider}/auth`;

  const response = await fetch(url, { credentials: 'include' });
  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(
      body?.error || body?.message || `Could not start the ${provider} connection (HTTP ${response.status}).`
    );
  }

  if (!body?.authUrl) {
    throw new Error(
      `The server did not return an authorization URL for ${provider}. ` +
      `Check that the ${provider.toUpperCase()}_CLIENT_ID and ` +
      `${provider.toUpperCase()}_CLIENT_SECRET environment variables are set.`
    );
  }

  return body as { authUrl: string; name?: string };
}

/**
 * Sends the browser to the provider's sign-in page. Used for a first connection
 * and for "Reconnect": signing in with the same account refreshes the existing
 * integration instead of adding a second one.
 */
export async function startOAuthConnect(provider: OAuthProvider, calendarName?: string): Promise<void> {
  const { authUrl } = await fetchAuthUrl(provider, calendarName);
  window.location.href = authUrl;
}

export function useGoogleCalendarAuth(name?: string) {
  return useQuery({
    queryKey: ['/api/integrations/google/auth', name],
    queryFn: async ({ queryKey }) => {
      const [_, calendarName] = queryKey;
      return fetchAuthUrl('google', calendarName as string | undefined);
    },
    enabled: false, // Only run when explicitly requested
    retry: false,
  });
}

export function useOutlookCalendarAuth(name?: string) {
  return useQuery({
    queryKey: ['/api/integrations/outlook/auth', name],
    queryFn: async ({ queryKey }) => {
      const [_, calendarName] = queryKey;
      return fetchAuthUrl('outlook', calendarName as string | undefined);
    },
    enabled: false, // Only run when explicitly requested
    retry: false,
  });
}

export function useConnectiCalCalendar() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (params: { calendarUrl: string, name?: string }) => {
      const res = await apiRequest('POST', '/api/integrations/ical/connect', {
        calendarUrl: params.calendarUrl,
        name: params.name || 'iCalendar'
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success!",
        description: "Successfully connected to iCalendar",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    },
    onError: (error) => {
      toast({
        title: "Error connecting to iCalendar",
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

export function useConnectiCloudCalendar() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (params: { appleId: string; appSpecificPassword: string; name?: string }) => {
      // apiRequest throws on non-OK responses with the server's error message
      const res = await apiRequest('POST', '/api/integrations/icloud/connect', {
        appleId: params.appleId,
        appSpecificPassword: params.appSpecificPassword,
        name: params.name || 'iCloud Calendar'
      });
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success!",
        description: "Successfully connected to iCloud Calendar. Your events will begin syncing shortly.",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    },
    onError: (error) => {
      // The error message already contains actionable guidance from the server
      toast({
        title: "iCloud Connection Failed",
        description: error.message || "Failed to connect to iCloud Calendar. Please check your Apple ID and app-specific password, and ensure Two-Factor Authentication is enabled.",
        variant: "destructive",
      });
    },
  });
}

// Updated to support disconnecting a specific calendar integration
export function useDisconnectCalendar(calendarType: ManageableIntegrationType, integrationId?: number) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id?: number) => {
      // If an ID is passed to the mutation function, use it; otherwise use the integrationId from the hook params
      const calendarId = id || integrationId;
      
      let url = `/api/integrations/${calendarType}/disconnect`;
      if (calendarId) {
        url = `/api/integrations/${calendarType}/disconnect/${calendarId}`;
      }
      
      const res = await apiRequest('POST', url, {});
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success!",
        description: calendarType === 'zoom'
          ? 'Successfully disconnected from Zoom'
          : `Successfully disconnected from ${calendarType} calendar`,
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      // Also invalidate events as they might be filtered by calendar
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
    },
    onError: (error) => {
      toast({
        title: calendarType === 'zoom' ? 'Error disconnecting from Zoom' : `Error disconnecting from ${calendarType} calendar`,
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

// Syncs one integration (by id) or every calendar of a type. For Zoom, which
// has no events to import, the same call tests the connection.
export function useSyncCalendar(calendarType: ManageableIntegrationType, integrationId?: number) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id?: number) => {
      // If an ID is passed to the mutation function, use it; otherwise use the integrationId from the hook params
      const targetId = id || integrationId;

      const res = targetId
        ? await apiRequest('POST', `/api/integrations/${targetId}/sync`, {})
        : await apiRequest('POST', '/api/sync', { calendarType });
      return res.json();
    },
    onSuccess: (data) => {
      const fetched = data?.result?.fetched;
      toast({
        title: calendarType === 'zoom' ? 'Zoom is connected' : 'Calendar synced',
        description: calendarType === 'zoom'
          ? 'SmartScheduler can create Zoom meetings for your bookings.'
          : typeof fetched === 'number'
            ? `Read ${fetched} event${fetched === 1 ? '' : 's'} from your calendar.`
            : data?.message || 'Your calendar is up to date.',
      });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    },
    onError: (error) => {
      toast({
        title: calendarType === 'zoom' ? 'Zoom connection test failed' : 'Calendar sync failed',
        description: error.message,
        variant: "destructive",
      });
      // A failed sync can flip the connection to "Reconnect"; show that.
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    },
  });
}

// The calendars inside one connected Google or Outlook account, with which of
// them block availability and which one receives bookings.
export function useIntegrationCalendars(integrationId: number, enabled = true) {
  return useQuery<IntegrationCalendars>({
    queryKey: [`/api/integrations/${integrationId}/calendars`],
    enabled,
    staleTime: 1000 * 60,
  });
}

export function useSaveCalendarSelection(integrationId: number) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (selection: { conflictCalendarIds: string[]; writeCalendarId: string }) => {
      const res = await apiRequest('PUT', `/api/integrations/${integrationId}/calendars`, selection);
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: 'Calendars saved',
        description: 'Your availability now reflects the calendars you selected.',
      });
      queryClient.invalidateQueries({ queryKey: [`/api/integrations/${integrationId}/calendars`] });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
    },
    onError: (error) => {
      toast({
        title: 'Could not save calendars',
        description: error.message,
        variant: "destructive",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
    },
  });
}

// New hook to set a calendar as primary
export function useSetPrimaryCalendar(calendarType: ManageableIntegrationType) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (integrationId: number) => {
      const res = await apiRequest('POST', `/api/integrations/${calendarType}/${integrationId}/primary`, {});
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Success!",
        description: `Successfully set calendar as primary`,
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      queryClient.invalidateQueries({ queryKey: ['/api/settings'] });
    },
    onError: (error) => {
      toast({
        title: "Error setting primary calendar",
        description: error.message,
        variant: "destructive",
      });
    },
  });
}
