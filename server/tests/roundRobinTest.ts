/**
 * Round-robin assignment on a team booking link.
 *
 * Found while testing team links after the December 2026 functional review:
 * every booking on a round-robin link went to the first member on the list.
 * The service tallies each member's bookings for the day and gives the next
 * one to whoever has fewest, but it gathered the team's links by asking for
 * the links of user -1 - nobody - so every tally was zero and the first
 * member always "had the fewest".
 *
 * Run with:  npx tsx server/tests/roundRobinTest.ts
 * Uses the in-memory storage; needs no database.
 */
delete process.env.USE_POSTGRES;
process.env.NODE_ENV = 'test';

let failures = 0;
const say = console.log;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    say(`  ok    ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

async function main(): Promise<void> {
  console.log = () => {};
  const { storage } = await import('../storage');
  const { teamSchedulingService } = await import('../utils/teamSchedulingService');

  const stamp = Date.now();
  const organization = await storage.createOrganization({ name: `RR Org ${stamp}` } as any);
  const team = await storage.createTeam({ name: `RR Team ${stamp}`, organizationId: organization.id } as any);
  const otherTeam = await storage.createTeam({ name: `Other Team ${stamp}`, organizationId: organization.id } as any);

  const member = (name: string) => storage.createUser({
    username: `${name}${stamp}`, password: 'x', email: `${name}${stamp}@example.org`,
    organizationId: organization.id, teamId: team.id,
  } as any);
  const [ana, ben, cy] = [await member('ana'), await member('ben'), await member('cy')];
  const members = [ana.id, ben.id, cy.id];

  const link = await storage.createBookingLink({
    userId: ana.id, slug: `rr-${stamp}`, title: 'Round robin', duration: 30, meetingType: 'video',
    isTeamBooking: true, teamId: team.id, teamMemberIds: members, assignmentMethod: 'round-robin',
  } as any);
  // A second link of the same team shares the rotation; another team's does not.
  const secondLink = await storage.createBookingLink({
    userId: ben.id, slug: `rr-second-${stamp}`, title: 'Round robin 2', duration: 30, meetingType: 'video',
    isTeamBooking: true, teamId: team.id, teamMemberIds: members, assignmentMethod: 'round-robin',
  } as any);
  const otherTeamLink = await storage.createBookingLink({
    userId: cy.id, slug: `rr-other-${stamp}`, title: 'Other team', duration: 30, meetingType: 'video',
    isTeamBooking: true, teamId: otherTeam.id, teamMemberIds: members, assignmentMethod: 'round-robin',
  } as any);

  const day = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
  day.setHours(9, 0, 0, 0);
  const slot = (n: number) => new Date(day.getTime() + n * 60 * 60 * 1000);

  /** What the booking route does: ask who is next, then store the booking under them. */
  const book = async (onLink: { id: number }, n: number, when = slot(n)): Promise<number> => {
    const assignedUserId = await teamSchedulingService.assignRoundRobin(team.id, members, when);
    await storage.createBooking({
      bookingLinkId: onLink.id, name: `Guest ${n}`, email: `guest${n}@example.org`,
      startTime: when, endTime: new Date(when.getTime() + 30 * 60 * 1000),
      status: 'confirmed', assignedUserId,
    } as any);
    return assignedUserId;
  };

  say('round-robin assignment');

  const firstThree = [await book(link, 0), await book(link, 1), await book(link, 2)];
  check('three bookings on one day go to three different members', firstThree, members);

  const nextThree = [await book(link, 3), await book(link, 4), await book(link, 5)];
  check('and the rotation starts over once everyone has one', nextThree, members);

  // Ana and Ben each take one through the team's other link; Cy is now behind.
  await book(secondLink, 6);
  await book(secondLink, 7);
  check('bookings made through the team\'s other link count', await book(link, 8), cy.id);

  // Another team's bookings for the same people are not part of this rotation.
  for (let n = 0; n < 3; n++) {
    await storage.createBooking({
      bookingLinkId: otherTeamLink.id, name: 'Elsewhere', email: 'elsewhere@example.org',
      startTime: slot(9 + n), endTime: new Date(slot(9 + n).getTime() + 30 * 60 * 1000),
      status: 'confirmed', assignedUserId: ana.id,
    } as any);
  }
  check('another team\'s bookings do not', await book(link, 12), ana.id);

  // The tally is per day, so a new day starts level.
  const nextDay = new Date(day.getTime() + 24 * 60 * 60 * 1000);
  check('a new day starts with the first member again', await book(link, 13, nextDay), ana.id);

  console.log = say;
  if (failures > 0) {
    console.error(`\n${failures} check(s) failed`);
    process.exitCode = 1;
  } else {
    say('\nall checks passed');
  }
}

main().then(() => process.exit(process.exitCode ?? 0)).catch(err => {
  console.error(err);
  process.exit(1);
});
