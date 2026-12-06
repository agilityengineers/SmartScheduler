/**
 * What happens to an account's belongings when the account is deleted.
 *
 * Deleting a user used to delete the `users` row and nothing else. Their
 * booking links stayed behind, still publicly reachable and bookable against
 * a host who no longer exists (in production: /adsfa and /virtual-coffee,
 * left by accounts 10 and 12), along with their calendar OAuth tokens and
 * login links.
 *
 * Removed with the account:
 *   - personal booking links;
 *   - credentials and access: login links, password-reset tokens, connected
 *     calendars (OAuth tokens), webhook and Slack connections;
 *   - private configuration: settings, availability schedules, date
 *     overrides, out-of-office, the mirrored calendar events.
 * Handed over instead of removed:
 *   - TEAM booking links, which the rest of the team still uses. They pass to
 *     another member of the same team (a manager first); only a team link
 *     with nobody left to own it is removed.
 * Kept:
 *   - bookings (the record of meetings that were held or are scheduled),
 *     audit logs and billing records.
 *
 * Works on anything with a pg-style query(), so it runs inside the deleting
 * transaction and can be checked against a scratch schema.
 */

interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

/** Tables holding rows that belong to exactly one user, keyed by user_id. */
const PER_USER_TABLES = [
  'auto_login_tokens',
  'password_reset_tokens',
  'calendar_integrations',
  'webhook_integrations',
  'slack_integrations',
  'settings',
  'availability_schedules',
  'date_overrides',
  'out_of_office',
  'events',
];

export interface LinkCleanup {
  deleted: { id: number; slug: string; formerOwner: number }[];
  reassigned: { id: number; slug: string; formerOwner: number; newOwner: number }[];
}

/** Someone else on the team who can take the link without a slug clash. */
async function findNewOwner(db: Queryable, link: any): Promise<number | null> {
  if (!link.is_team_booking || link.team_id == null) return null;
  const { rows } = await db.query(
    `SELECT u.id
       FROM users u
      WHERE u.team_id = $1
        AND u.id <> $2
        AND u.disabled_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM booking_links o WHERE o.user_id = u.id AND o.slug = $3)
      ORDER BY (u.role = 'team_manager') DESC, (u.role = 'company_admin') DESC, u.id
      LIMIT 1`,
    [link.team_id, link.user_id, link.slug]
  );
  return rows.length > 0 ? rows[0].id : null;
}

async function settleLinks(db: Queryable, links: any[]): Promise<LinkCleanup> {
  const result: LinkCleanup = { deleted: [], reassigned: [] };
  for (const link of links) {
    const newOwner = await findNewOwner(db, link);
    if (newOwner !== null) {
      await db.query('UPDATE booking_links SET user_id = $1 WHERE id = $2', [newOwner, link.id]);
      result.reassigned.push({ id: link.id, slug: link.slug, formerOwner: link.user_id, newOwner });
    } else {
      await db.query('DELETE FROM booking_links WHERE id = $1', [link.id]);
      result.deleted.push({ id: link.id, slug: link.slug, formerOwner: link.user_id });
    }
  }
  return result;
}

/** Stop assigning meetings to someone who is gone. */
async function removeFromTeamRotations(db: Queryable, userId: number): Promise<void> {
  await db.query(
    `UPDATE booking_links
        SET team_member_ids = COALESCE(
              (SELECT jsonb_agg(member) FROM jsonb_array_elements(team_member_ids) AS member
                WHERE member <> to_jsonb($1::int)),
              '[]'::jsonb)
      WHERE jsonb_typeof(team_member_ids) = 'array'
        AND team_member_ids @> to_jsonb($1::int)`,
    [userId]
  );
}

export interface AccountDeletion extends LinkCleanup {
  /** False when there was no such user. */
  userDeleted: boolean;
}

/**
 * Deletes a user and everything listed above. Call inside a transaction.
 */
export async function deleteUserAndData(db: Queryable, userId: number): Promise<AccountDeletion> {
  const { rows: links } = await db.query(
    'SELECT id, user_id, slug, team_id, is_team_booking FROM booking_links WHERE user_id = $1 ORDER BY id',
    [userId]
  );
  const linkCleanup = await settleLinks(db, links);
  await removeFromTeamRotations(db, userId);

  for (const table of PER_USER_TABLES) {
    await db.query(`DELETE FROM ${table} WHERE user_id = $1`, [userId]);
  }

  const deleted = await db.query('DELETE FROM users WHERE id = $1', [userId]);
  return { ...linkCleanup, userDeleted: (deleted.rowCount ?? 0) > 0 };
}

/**
 * Deals with booking links whose owner was deleted before deletion cleaned up
 * after itself. Same rule as above: a team link is handed to a remaining team
 * member, any other is removed. Safe to run on every boot.
 */
export async function cleanupOrphanedBookingLinks(db: Queryable): Promise<LinkCleanup> {
  const { rows: orphans } = await db.query(
    `SELECT bl.id, bl.user_id, bl.slug, bl.team_id, bl.is_team_booking
       FROM booking_links bl
      WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = bl.user_id)
      ORDER BY bl.id`
  );
  return settleLinks(db, orphans);
}
