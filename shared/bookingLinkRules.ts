/**
 * Rules a booking link has to satisfy, shared by the form that edits one and
 * the API that stores it so the two cannot drift.
 */

export const IN_PERSON = 'in-person';
export const LOCATION_REQUIRED_MESSAGE = 'Enter a location for in-person meetings.';

/** Booking links are in-person unless they say otherwise (the column default). */
export function isInPerson(meetingType: string | null | undefined): boolean {
  return (meetingType ?? IN_PERSON) === IN_PERSON;
}

/**
 * An in-person meeting has to say where. Without a location the invitee's
 * confirmation and calendar invite tell them to turn up, and not where.
 * Returns the message to show, or null when there is nothing wrong.
 */
export function locationError(
  meetingType: string | null | undefined,
  location: string | null | undefined
): string | null {
  if (!isInPerson(meetingType)) return null;
  return typeof location === 'string' && location.trim() ? null : LOCATION_REQUIRED_MESSAGE;
}

/**
 * The same check for an update, which may carry only some fields: the stored
 * link supplies whatever the request leaves out. Applies only when the request
 * touches the meeting type or the location, so an unrelated change to a link
 * saved before this rule existed is not refused.
 */
export function locationErrorForUpdate(
  existing: { meetingType?: string | null; location?: string | null },
  changes: { meetingType?: string | null; location?: string | null }
): string | null {
  const touchesType = Object.prototype.hasOwnProperty.call(changes, 'meetingType');
  const touchesLocation = Object.prototype.hasOwnProperty.call(changes, 'location');
  if (!touchesType && !touchesLocation) return null;

  return locationError(
    touchesType ? changes.meetingType : existing.meetingType,
    touchesLocation ? changes.location : existing.location
  );
}
