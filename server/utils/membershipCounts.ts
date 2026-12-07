/**
 * Head counts for the Admin > Organizations and Admin > Teams tables.
 *
 * Those tables showed "0 teams / 0 users" and "0 members" for everything: the
 * cells were the literal 0, with no query behind them. This is the count, kept
 * as a pure function of the rows so it can be checked without a database.
 */

interface CountedUser {
  organizationId?: number | null;
  teamId?: number | null;
}

interface CountedTeam {
  id: number;
  organizationId?: number | null;
}

export interface MembershipCounts {
  /** By organization id. */
  organizations: Record<number, { teams: number; users: number }>;
  /** By team id. */
  teams: Record<number, { members: number }>;
}

export function countMembership(users: CountedUser[], teams: CountedTeam[]): MembershipCounts {
  const counts: MembershipCounts = { organizations: {}, teams: {} };
  const organization = (id: number) => (counts.organizations[id] ||= { teams: 0, users: 0 });

  for (const team of teams) {
    counts.teams[team.id] = { members: 0 };
    if (team.organizationId) organization(team.organizationId).teams++;
  }

  for (const user of users) {
    if (user.organizationId) organization(user.organizationId).users++;
    // A user pointing at a team that no longer exists is not a member of anything.
    if (user.teamId && counts.teams[user.teamId]) counts.teams[user.teamId].members++;
  }

  return counts;
}
