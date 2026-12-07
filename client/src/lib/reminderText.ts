/**
 * Wording for reminder previews.
 *
 * `formatReminderTime` (hooks/useReminders) describes WHEN a reminder is sent:
 * "15 minutes before". The previews describe the meeting from the reader's
 * side - "starts in 15 minutes" - and used to reuse that string, which read
 * "scheduled to start in 15 minutes before".
 */

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** How long before the meeting, as a bare duration: "15 minutes", "1 hour", "2 days". */
export function reminderLeadTime(minutes: number): string {
  if (minutes < 60) return plural(minutes, 'minute');
  if (minutes < 24 * 60) {
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    return rest ? `${plural(hours, 'hour')} ${plural(rest, 'minute')}` : plural(hours, 'hour');
  }
  return plural(Math.floor(minutes / (24 * 60)), 'day');
}

/** Completes "…is scheduled to start ___" / "Starts ___": "in 15 minutes", or "now". */
export function reminderStartPhrase(minutes: number): string {
  return minutes <= 0 ? 'now' : `in ${reminderLeadTime(minutes)}`;
}
