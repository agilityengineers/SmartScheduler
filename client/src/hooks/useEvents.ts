import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { Event, InsertEvent } from "@shared/schema";
import { useToast } from "@/hooks/use-toast";
import { visibleRange } from "@/lib/calendarRange";

/**
 * The URL for a filtered event list. Exported so the filters are checked in
 * one place: they used to be assembled and then never sent.
 */
export function eventsUrl(
  startDate?: Date,
  endDate?: Date,
  calendarIntegrationId?: number,
  calendarType?: string,
  organizationId?: number,
  teamId?: number
): string {
  const params = new URLSearchParams();
  if (startDate) params.set('start', startDate.toISOString());
  if (endDate) params.set('end', endDate.toISOString());
  if (calendarIntegrationId) params.set('calendarIntegrationId', String(calendarIntegrationId));
  if (calendarType) params.set('calendarType', calendarType);
  if (organizationId) params.set('organizationId', String(organizationId));
  if (teamId) params.set('teamId', String(teamId));
  const query = params.toString();
  return `/api/events${query ? `?${query}` : ''}`;
}

export function useEvents(
  startDate?: Date, 
  endDate?: Date, 
  calendarIntegrationId?: number,
  calendarType?: 'google' | 'outlook' | 'ical',
  organizationId?: number,
  teamId?: number
) {
  const url = eventsUrl(startDate, endDate, calendarIntegrationId, calendarType, organizationId, teamId);

  return useQuery<Event[]>({
    // First element stays '/api/events' so invalidating that key still
    // refreshes every filtered list.
    queryKey: [
      '/api/events', 
      startDate?.toISOString(), 
      endDate?.toISOString(), 
      calendarIntegrationId,
      calendarType,
      organizationId,
      teamId
    ],
    // The shared default fetches queryKey[0] alone, which dropped the date
    // range and every other filter: each view received every event the user
    // has. Fetch the URL that carries them.
    queryFn: async () => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) {
        let message = `${res.status}: ${res.statusText}`;
        try {
          const body = await res.json();
          if (body?.message) message = body.message;
        } catch {
          // keep the status line
        }
        throw new Error(message);
      }
      return res.json();
    },
  });
}

/** Events for the Sunday-to-Saturday week containing `date`, in `timeZone`. */
export function useWeeklyEvents(
  date: Date = new Date(),
  calendarIntegrationId?: number,
  calendarType?: 'google' | 'outlook' | 'ical',
  organizationId?: number,
  teamId?: number,
  timeZone: string = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
) {
  const { start, end } = visibleRange(date, 'week', timeZone);
  return useEvents(start, end, calendarIntegrationId, calendarType, organizationId, teamId);
}

export function useEvent(id: number | null) {
  return useQuery<Event>({
    queryKey: ['/api/events', id],
    enabled: id !== null,
  });
}

export function useCreateEvent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (event: Omit<InsertEvent, 'userId'>) => {
      // Convert Date objects to ISO strings before sending to API
      const processedEvent = {
        ...event,
        startTime: event.startTime instanceof Date ? event.startTime.toISOString() : event.startTime,
        endTime: event.endTime instanceof Date ? event.endTime.toISOString() : event.endTime
      };
      
      console.log('Sending event data:', processedEvent);
      const res = await apiRequest('POST', '/api/events', processedEvent);
      if (!res.ok) {
        const errorData = await res.json();
        console.error('Event creation error:', errorData);
        throw new Error(errorData.message || 'Failed to create event');
      }
      return res.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Event created",
        description: "Your event has been successfully created",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
      
      // Also invalidate queries that might be filtered by the calendar type or integration
      if (data && data.calendarType) {
        queryClient.invalidateQueries({ 
          queryKey: ['/api/events', undefined, undefined, undefined, data.calendarType] 
        });
      }
      if (data && data.calendarIntegrationId) {
        queryClient.invalidateQueries({ 
          queryKey: ['/api/events', undefined, undefined, data.calendarIntegrationId] 
        });
      }
    },
    onError: (error) => {
      console.error('Event creation error:', error);
      toast({
        title: "Error creating event",
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

export function useUpdateEvent(id: number) {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (event: Partial<Event>) => {
      // Convert Date objects to ISO strings before sending to API
      const processedEvent = {
        ...event,
        startTime: event.startTime instanceof Date ? event.startTime.toISOString() : event.startTime,
        endTime: event.endTime instanceof Date ? event.endTime.toISOString() : event.endTime
      };
      
      const res = await apiRequest('PUT', `/api/events/${id}`, processedEvent);
      return res.json();
    },
    onSuccess: (data) => {
      toast({
        title: "Event updated",
        description: "Your event has been successfully updated",
      });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
      queryClient.invalidateQueries({ queryKey: ['/api/events', id] });
      
      // Also invalidate queries that might be filtered by the calendar type or integration
      if (data && data.calendarType) {
        queryClient.invalidateQueries({ 
          queryKey: ['/api/events', undefined, undefined, undefined, data.calendarType] 
        });
      }
      if (data && data.calendarIntegrationId) {
        queryClient.invalidateQueries({ 
          queryKey: ['/api/events', undefined, undefined, data.calendarIntegrationId] 
        });
      }
    },
    onError: (error) => {
      toast({
        title: "Error updating event",
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

export function useDeleteEvent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // To store event details before deletion for invalidating queries
  let eventDetails: Event | null = null;

  return useMutation({
    mutationFn: async (eventToDelete: number | Event) => {
      const id = typeof eventToDelete === 'number' ? eventToDelete : eventToDelete.id;
      
      // If we have the full event object, store it for invalidation
      if (typeof eventToDelete !== 'number') {
        eventDetails = eventToDelete;
      }
      
      const res = await apiRequest('DELETE', `/api/events/${id}`, null);
      return res.json();
    },
    onSuccess: () => {
      toast({
        title: "Event deleted",
        description: "Your event has been successfully deleted",
      });
      
      // Invalidate all event queries
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
      
      // If we have the event details, also invalidate specific queries
      if (eventDetails) {
        if (eventDetails.calendarType) {
          queryClient.invalidateQueries({ 
            queryKey: ['/api/events', undefined, undefined, undefined, eventDetails.calendarType] 
          });
        }
        if (eventDetails.calendarIntegrationId) {
          queryClient.invalidateQueries({ 
            queryKey: ['/api/events', undefined, undefined, eventDetails.calendarIntegrationId] 
          });
        }
      }
    },
    onError: (error) => {
      toast({
        title: "Error deleting event",
        description: error.message,
        variant: "destructive",
      });
    },
  });
}

// Helper functions to work with events
export function getEventDuration(event: Event): number {
  const start = new Date(event.startTime);
  const end = new Date(event.endTime);
  return (end.getTime() - start.getTime()) / (1000 * 60); // Duration in minutes
}

export function getEventColor(calendarType: string): { bg: string, border: string, text: string } {
  switch (calendarType) {
    case 'google':
      return { 
        bg: 'bg-blue-100', 
        border: 'border-l-4 border-primary', 
        text: 'text-primary' 
      };
    case 'outlook':
      return { 
        bg: 'bg-purple-100', 
        border: 'border-l-4 border-purple-700', 
        text: 'text-purple-700' 
      };
    case 'ical':
      return { 
        bg: 'bg-amber-100', 
        border: 'border-l-4 border-amber-700', 
        text: 'text-amber-700' 
      };
    default:
      return { 
        bg: 'bg-green-100', 
        border: 'border-l-4 border-secondary', 
        text: 'text-secondary' 
      };
  }
}

// Helper function to get the info/icon for a calendar service type
export function getCalendarTypeInfo(calendarType: string): { 
  name: string, 
  icon: string, 
  color: string 
} {
  switch (calendarType) {
    case 'google':
      return { 
        name: 'Google Calendar', 
        icon: 'calendar_month', 
        color: 'text-primary' 
      };
    case 'outlook':
      return { 
        name: 'Outlook Calendar', 
        icon: 'event_note', 
        color: 'text-purple-700' 
      };
    case 'ical':
      return { 
        name: 'iCalendar', 
        icon: 'event_available', 
        color: 'text-amber-700' 
      };
    default:
      return { 
        name: 'Calendar', 
        icon: 'calendar_today', 
        color: 'text-secondary' 
      };
  }
}
