import { useState, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { format } from 'date-fns';
import { toZonedTime, formatInTimeZone } from 'date-fns-tz';
import { isValidTimeZone } from '@/lib/calendarRange';

export interface TimeZone {
  id: string;
  name: string;
  offset: string;
  value?: string; // For backward compatibility
  label?: string; // For backward compatibility
}

/**
 * Format a date and time based on the provided timezone
 * @param date The date to format
 * @param timeZone The timezone to use for formatting
 * @param formatString The format string (default: 'PPpp')
 * @returns Formatted date and time string
 */
export function formatDateTime(date: Date | string, timeZone: string = 'UTC', formatString: string = 'PPpp'): string {
  if (!date) return '';
  
  try {
    // Convert to Date object if string
    const dateObj = typeof date === 'string' ? new Date(date) : date;
    
    // Convert the UTC date to the target timezone
    const zonedDate = toZonedTime(dateObj, timeZone);

    // Format the date
    const result = format(zonedDate, formatString);
    
    return result;
  } catch (error) {
    console.error('Error formatting date:', error);
    return typeof date === 'string' ? date : date.toString();
  }
}

/**
 * Format a date/time range with the same timezone
 * @param startDate Start date/time
 * @param endDate End date/time
 * @param timeZone Timezone to use
 * @param formatOptions Options for formatting
 * @returns Formatted date/time range string
 */
export function formatDateTimeRange(
  startDate: Date | string,
  endDate: Date | string,
  timeZone: string = 'UTC',
  formatOptions: {
    dateFormat?: string; 
    timeFormat?: string;
    sameDayTimeOnly?: boolean;
  } = {}
): string {
  if (!startDate || !endDate) return '';

  const startObj = typeof startDate === 'string' ? new Date(startDate) : startDate;
  const endObj = typeof endDate === 'string' ? new Date(endDate) : endDate;
  
  // Convert to timezone
  const zonedStartDate = toZonedTime(startObj, timeZone);
  const zonedEndDate = toZonedTime(endObj, timeZone);
  
  // Format options
  const dateFormat = formatOptions.dateFormat || 'MMM d, yyyy';
  const timeFormat = formatOptions.timeFormat || 'h:mm a';
  
  // Check if same day
  const startDay = format(zonedStartDate, 'yyyy-MM-dd');
  const endDay = format(zonedEndDate, 'yyyy-MM-dd');
  const isSameDay = startDay === endDay;
  
  if (isSameDay && formatOptions.sameDayTimeOnly) {
    // Format as: "March 15, 2023, 2:30 PM - 3:30 PM"
    return `${format(zonedStartDate, dateFormat)}, ${format(zonedStartDate, timeFormat)} - ${format(zonedEndDate, timeFormat)}`;
  } else {
    // Format as: "March 15, 2023, 2:30 PM - March 16, 2023, 3:30 PM"
    return `${format(zonedStartDate, dateFormat)}, ${format(zonedStartDate, timeFormat)} - ${format(zonedEndDate, dateFormat)}, ${format(zonedEndDate, timeFormat)}`;
  }
}

/**
 * Convert a date from one timezone to another
 * @param date The date to convert
 * @param fromTimeZone Source timezone
 * @param toTimeZone Target timezone
 * @returns Date object in the target timezone
 */
export function convertTimeZone(date: Date | string, fromTimeZone: string, toTimeZone: string): Date {
  if (!date) return new Date();
  
  try {
    // Convert to Date object if string
    const dateObj = typeof date === 'string' ? new Date(date) : date;
    
    // We can convert directly to the target timezone
    // date-fns-tz doesn't have a direct way to convert between timezones
    // so we use the format string representation of the date in the source timezone
    // and then parse it in the target timezone
    return toZonedTime(dateObj, toTimeZone);
  } catch (error) {
    console.error('Error converting timezone:', error);
    return typeof date === 'string' ? new Date(date) : date;
  }
}

/** The timezone this browser is in. Never the server's. */
export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

/** "UTC-05:00" for a timezone right now (DST-aware). */
function currentOffsetLabel(timeZone: string): string {
  try {
    return `UTC${formatInTimeZone(new Date(), timeZone, 'xxx')}`;
  } catch {
    return 'UTC+00:00';
  }
}

/**
 * The signed-in user's timezone: the one value stored for the account and
 * shown in Settings, which every screen should display times in. Falls back
 * to the browser's timezone while it loads or when nobody is signed in.
 *
 * This used to ask the server to "detect" a timezone, and the server could
 * only report its own clock's zone - UTC in production - which is why the
 * Meetings calendar opened in UTC for an Eastern account.
 */
export function useCurrentTimeZone() {
  const { data, isLoading, error } = useQuery<{ timezone?: string | null } | null>({
    queryKey: ['/api/users/current'],
    queryFn: async () => {
      const res = await fetch('/api/users/current', { credentials: 'include' });
      return res.ok ? res.json() : null;
    },
    staleTime: 5 * 60 * 1000,
  });

  const stored = data?.timezone;
  const timeZone = stored && isValidTimeZone(stored) ? stored : browserTimeZone();

  return {
    timeZone,
    timeZoneOffset: currentOffsetLabel(timeZone),
    isLoading,
    error: (error as Error | null) ?? null,
    /** True once the value is the stored one rather than the browser fallback. */
    isStored: !!stored && isValidTimeZone(stored),
  };
}

export function useTimeZones() {
  const [data, setData] = useState<TimeZone[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isError, setIsError] = useState(false);
  // For a visitor who is not signed in, the only timezone we can know is the
  // browser's.
  const [userTimeZone] = useState<string>(browserTimeZone);

  useEffect(() => {
    async function fetchTimeZones() {
      try {
        // Fetch all timezones
        const timezonesResponse = await fetch('/api/timezones');
        if (timezonesResponse.ok) {
          const timezones = await timezonesResponse.json();
          setData(timezones);
        } else {
          throw new Error('Failed to fetch timezones');
        }
      } catch (error) {
        console.error('Error fetching timezones:', error);
        setIsError(true);
      } finally {
        setIsLoading(false);
      }
    }

    fetchTimeZones();
  }, []);

  return { data, isLoading, isError, userTimeZone };
}
