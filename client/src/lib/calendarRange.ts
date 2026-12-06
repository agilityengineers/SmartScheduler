import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';

/**
 * Which events belong on screen, and where, for the Meetings calendar.
 *
 * Everything here works on calendar days in a named timezone ("2026-12-07 in
 * America/New_York") rather than on the browser's local clock, so the grid
 * shows the same thing whatever machine it is opened on, and a week means the
 * same seven days to the query that fetches events and the code that draws
 * them.
 *
 * Kept free of React so it can be checked from a plain script
 * (server/tests/calendarRangeTest.ts).
 */

export type CalendarView = 'day' | 'week' | 'month';

/** A span of time: `start` inclusive, `end` exclusive. */
export interface VisibleRange {
  start: Date;
  end: Date;
}

interface Timed {
  startTime: Date | string;
  endTime: Date | string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !timeZone) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The calendar day (yyyy-MM-dd) an instant falls on in `timeZone`. */
export function dayKey(instant: Date | string, timeZone: string): string {
  return formatInTimeZone(new Date(instant), timeZone, 'yyyy-MM-dd');
}

/** Day arithmetic on a yyyy-MM-dd key, independent of any clock. */
export function addDaysToKey(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** 0 = Sunday ... 6 = Saturday. */
export function weekdayOfKey(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

/** The instant a calendar day begins in `timeZone`. */
export function startOfDayKey(key: string, timeZone: string): Date {
  return fromZonedTime(`${key}T00:00:00`, timeZone);
}

function firstOfMonthKey(key: string, monthOffset = 0): string {
  const [y, m] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + monthOffset, 1)).toISOString().slice(0, 10);
}

/** The first day shown: the day itself, the week's Sunday, or the Sunday on or before the 1st. */
function firstVisibleKey(date: Date, view: CalendarView, timeZone: string): string {
  const key = dayKey(date, timeZone);
  if (view === 'day') return key;
  if (view === 'week') return addDaysToKey(key, -weekdayOfKey(key));
  const first = firstOfMonthKey(key);
  return addDaysToKey(first, -weekdayOfKey(first));
}

/** The first day NOT shown. */
function endVisibleKey(date: Date, view: CalendarView, timeZone: string): string {
  const key = dayKey(date, timeZone);
  if (view === 'day') return addDaysToKey(key, 1);
  if (view === 'week') return addDaysToKey(firstVisibleKey(date, view, timeZone), 7);
  // Month grid: whole weeks, so the days of neighbouring months that share a
  // row with this one have their events too.
  const next = firstOfMonthKey(key, 1);
  const weekday = weekdayOfKey(next);
  return weekday === 0 ? next : addDaysToKey(next, 7 - weekday);
}

/** The days on screen for `view`, as yyyy-MM-dd keys in `timeZone`. */
export function visibleDayKeys(date: Date, view: CalendarView, timeZone: string): string[] {
  const keys: string[] = [];
  const end = endVisibleKey(date, view, timeZone);
  for (let key = firstVisibleKey(date, view, timeZone); key < end; key = addDaysToKey(key, 1)) {
    keys.push(key);
  }
  return keys;
}

/** The span of time on screen for `view` around `date`, in `timeZone`. */
export function visibleRange(date: Date, view: CalendarView, timeZone: string): VisibleRange {
  return {
    start: startOfDayKey(firstVisibleKey(date, view, timeZone), timeZone),
    end: startOfDayKey(endVisibleKey(date, view, timeZone), timeZone),
  };
}

function overlaps(event: Timed, start: Date, end: Date): boolean {
  const eventStart = new Date(event.startTime).getTime();
  const eventEnd = new Date(event.endTime).getTime();
  // An event with no length still belongs to the moment it happens at.
  if (eventEnd <= eventStart) return eventStart >= start.getTime() && eventStart < end.getTime();
  return eventStart < end.getTime() && eventEnd > start.getTime();
}

/** Only the events that touch the range. Events elsewhere are never drawn. */
export function eventsInRange<T extends Timed>(events: T[], range: VisibleRange): T[] {
  return events.filter(event => overlaps(event, range.start, range.end));
}

/** One event's block on one day column. */
export interface EventSegment<T> {
  event: T;
  /** Which of the visible days this block sits on (0 = first). */
  dayIndex: number;
  dayKey: string;
  /** Minutes from the top of the day column, by the wall clock in the timezone. */
  startMinutes: number;
  durationMinutes: number;
  /** False when this block continues an event that began on an earlier day. */
  startsHere: boolean;
}

function minutesIntoDay(instant: Date, timeZone: string): number {
  const [h, m] = formatInTimeZone(instant, timeZone, 'H:m').split(':').map(Number);
  return h * 60 + m;
}

/**
 * Lays events out on the given days. An event is drawn once per day it
 * touches, clipped to that day, so one that runs past midnight - or began
 * before the first visible day - appears where it actually is.
 */
export function layoutEvents<T extends Timed>(events: T[], dayKeys: string[], timeZone: string): EventSegment<T>[] {
  const segments: EventSegment<T>[] = [];

  dayKeys.forEach((key, dayIndex) => {
    const dayStart = startOfDayKey(key, timeZone);
    const dayEnd = startOfDayKey(addDaysToKey(key, 1), timeZone);

    for (const event of events) {
      if (!overlaps(event, dayStart, dayEnd)) continue;
      const eventStart = new Date(event.startTime);
      const eventEnd = new Date(event.endTime);
      const start = eventStart < dayStart ? dayStart : eventStart;
      const end = eventEnd > dayEnd ? dayEnd : eventEnd;

      segments.push({
        event,
        dayIndex,
        dayKey: key,
        startMinutes: minutesIntoDay(start, timeZone),
        durationMinutes: Math.max(0, (end.getTime() - start.getTime()) / 60000),
        startsHere: eventStart >= dayStart,
      });
    }
  });

  return segments;
}

/** Events grouped under every visible day they touch (for the month grid). */
export function eventsByDay<T extends Timed>(events: T[], dayKeys: string[], timeZone: string): Record<string, T[]> {
  const grouped: Record<string, T[]> = {};
  for (const segment of layoutEvents(events, dayKeys, timeZone)) {
    (grouped[segment.dayKey] ||= []).push(segment.event);
  }
  return grouped;
}

/** Previous / next day, week or month, staying on the calendar of `timeZone`. */
export function shiftDate(date: Date, view: CalendarView, step: 1 | -1, timeZone: string): Date {
  const key = dayKey(date, timeZone);
  let target: string;

  if (view === 'day') {
    target = addDaysToKey(key, step);
  } else if (view === 'week') {
    target = addDaysToKey(key, 7 * step);
  } else {
    // Same day of the neighbouring month, or its last day when it is shorter.
    const day = Number(key.slice(8));
    const first = firstOfMonthKey(key, step);
    const lastDay = Number(addDaysToKey(firstOfMonthKey(key, step + 1), -1).slice(8));
    target = `${first.slice(0, 8)}${String(Math.min(day, lastDay)).padStart(2, '0')}`;
  }

  // Noon, so the instant is unambiguously on that day in every timezone that
  // could be picked next.
  return fromZonedTime(`${target}T12:00:00`, timeZone);
}

/** "9:00 AM" by the wall clock in `timeZone`. */
export function formatClock(instant: Date | string, timeZone: string): string {
  return formatInTimeZone(new Date(instant), timeZone, 'h:mm a');
}

/** "December 6 - 12, 2026", "December 7, 2026" or "December 2026" for the header. */
export function formatVisibleLabel(date: Date, view: CalendarView, timeZone: string): string {
  const noon = (key: string) => new Date(startOfDayKey(key, timeZone).getTime() + DAY_MS / 2);
  const key = dayKey(date, timeZone);

  if (view === 'day') return formatInTimeZone(noon(key), timeZone, 'EEEE, MMMM d, yyyy');
  if (view === 'month') return formatInTimeZone(noon(key), timeZone, 'MMMM yyyy');

  const first = addDaysToKey(key, -weekdayOfKey(key));
  const last = addDaysToKey(first, 6);
  const sameMonth = first.slice(0, 7) === last.slice(0, 7);
  const sameYear = first.slice(0, 4) === last.slice(0, 4);
  const from = formatInTimeZone(noon(first), timeZone, sameYear ? 'MMMM d' : 'MMMM d, yyyy');
  const to = formatInTimeZone(noon(last), timeZone, sameMonth ? 'd, yyyy' : 'MMMM d, yyyy');
  return `${from} - ${to}`;
}
