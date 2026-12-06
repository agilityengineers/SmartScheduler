import { storage } from '../storage';

/**
 * The one answer to "what timezone is this user in?".
 *
 * A user's timezone lives in two columns for historical reasons:
 * `users.timezone` (returned by /api/users/current, read by email and booking
 * code) and `settings.preferred_timezone` (what Settings > Timezone writes,
 * and what booking pages read first). Nothing kept them in step, so an account
 * could be Eastern on one screen and UTC on another.
 *
 * Reads go through resolveUserTimeZone / getUserTimeZone. Writes go through
 * setUserTimeZone, which updates both columns. reconcileUserTimeZones repairs
 * rows that drifted apart before this existed.
 */

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export function isValidTimeZone(timeZone: unknown): timeZone is string {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The timezone to use for a user, given their two rows.
 *
 * The settings value wins when there is one: it is the value the user picked
 * in Settings, and the one booking pages already preferred, so availability
 * does not move for anyone. The account value is the fallback for users who
 * have no settings row yet.
 */
export function resolveUserTimeZone(
  user: { timezone?: string | null } | null | undefined,
  settings: { preferredTimezone?: string | null } | null | undefined
): string {
  if (isValidTimeZone(settings?.preferredTimezone)) return settings!.preferredTimezone!;
  if (isValidTimeZone(user?.timezone)) return user!.timezone!;
  return 'UTC';
}

export async function getUserTimeZone(userId: number): Promise<string> {
  const [user, settings] = await Promise.all([storage.getUser(userId), storage.getSettings(userId)]);
  return resolveUserTimeZone(user, settings);
}

/**
 * Stores a user's timezone in both places it is read from. Throws on a value
 * that is not an IANA timezone, so a typo cannot reach either column.
 */
export async function setUserTimeZone(userId: number, timeZone: string): Promise<string> {
  if (!isValidTimeZone(timeZone)) {
    throw new Error(`"${timeZone}" is not a valid timezone`);
  }

  await storage.updateUser(userId, { timezone: timeZone });
  // No settings row yet is fine: it is created from the account value on
  // first read.
  if (await storage.getSettings(userId)) {
    await storage.updateSettings(userId, { preferredTimezone: timeZone });
  }
  return timeZone;
}

/**
 * One-off repair, safe to run on every boot: where an account and its
 * settings disagree, copy the settings value onto the account (the same
 * precedence resolveUserTimeZone applies). Returns how many accounts changed.
 */
export async function reconcileUserTimeZones(db: Queryable): Promise<number> {
  const result = await db.query(
    `UPDATE users u
        SET timezone = s.preferred_timezone
       FROM settings s
      WHERE s.user_id = u.id
        AND s.preferred_timezone IS NOT NULL
        AND s.preferred_timezone <> ''
        AND u.timezone IS DISTINCT FROM s.preferred_timezone`
  );
  return result.rowCount ?? 0;
}
