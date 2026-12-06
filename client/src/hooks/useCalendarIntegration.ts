import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { CalendarIntegration } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";

export function useCalendarIntegrations() {
  return useQuery({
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
async function fetchAuthUrl(provider: 'google' | 'outlook', calendarName?: string) {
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
      `Check that the ${provider === 'google' ? 'GOOGLE' : 'OUTLOOK'}_CLIENT_ID and ` +
      `${provider === 'google' ? 'GOOGLE' : 'OUTLOOK'}_CLIENT_SECRET environment variables are set.`
    );
  }

  return body as { authUrl: string; name?: string };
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
export function useDisconnectCalendar(calendarType: 'google' | 'outlook' | 'ical' | 'icloud', integrationId?: number) {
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
        description: `Successfully disconnected from ${calendarType} calendar`,
      });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      // Also invalidate events as they might be filtered by calendar
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
    },
    onError: (error) => {
      toast({
        title: `Error disconnecting from ${calendarType} calendar`,
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

// Re-syncs one calendar integration (or, with no id, every calendar of that
// type) and refreshes the integration list so its status and "last synced"
// time reflect what actually happened.
export function useSyncCalendar(calendarType: 'google' | 'outlook' | 'ical' | 'icloud', integrationId?: number) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (id?: number) => {
      const calendarId = id || integrationId;
      // The id travels in the body: POST /api/sync is the only sync route.
      // This used to post to /api/sync/:id, which does not exist.
      const body = calendarId ? { calendarType, integrationId: calendarId } : { calendarType };
      const res = await apiRequest('POST', '/api/sync', body);
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Calendar synced",
        description: "Your events are up to date.",
      });
    },
    onError: (error) => {
      toast({
        title: "Calendar sync failed",
        description: error.message,
        variant: "destructive",
      });
    },
    onSettled: () => {
      // Success or failure, the server has recorded a new sync status.
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
    },
  });
}

// New hook to set a calendar as primary
export function useSetPrimaryCalendar(calendarType: 'google' | 'outlook' | 'ical' | 'icloud') {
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
