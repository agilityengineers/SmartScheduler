/**
 * Checks on which events the Meetings calendar shows for a week, and where.
 *
 * The production fault: the weeks of Dec 6-12, 13-19 and 20-26 all showed the
 * same events (a "November Vistage Meeting" every Thursday). The view asked
 * for a date range but the request never carried it, so every week received
 * every event and drew each one on its weekday. The grid also drew by the
 * browser's clock while its timezone selector said UTC.
 *
 * Deliberately run under several process timezones (see the bottom of this
 * file): the answers must not depend on the machine's clock.
 *
 * Run with:  npx tsx server/tests/calendarRangeTest.ts
 */
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import {
  dayKey, eventsByDay, eventsInRange, formatClock, formatVisibleLabel, layoutEvents, shiftDate,
  visibleDayKeys, visibleRange,
} from '../../client/src/lib/calendarRange';
import { eventsUrl } from '../../client/src/hooks/useEvents';

const ET = 'America/New_York';

let failures = 0;

function check(name: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ok    ${name}`);
  } else {
    failures++;
    console.error(`  FAIL  ${name}\n        expected ${e}\n        actual   ${a}`);
  }
}

interface Ev { id: number; title: string; startTime: string; endTime: string }
let nextId = 1;
const ev = (title: string, startTime: string, endTime: string): Ev => ({ id: nextId++, title, startTime, endTime });

// What the account actually holds: old events, and a few in December.
// Times are written as UTC instants; Eastern is UTC-5 in December.
const events: Ev[] = [
  ev('November Vistage Meeting', '2026-11-19T13:00:00Z', '2026-11-19T21:00:00Z'),  // Thu Nov 19, 8am-4pm ET
  ev('Standup', '2026-12-07T14:00:00Z', '2026-12-07T14:30:00Z'),                    // Mon Dec 7, 9:00-9:30 ET
  ev('Client call', '2026-12-07T15:00:00Z', '2026-12-07T16:00:00Z'),                // Mon Dec 7, 10-11 ET
  ev('Saturday dinner', '2026-12-13T00:30:00Z', '2026-12-13T02:00:00Z'),            // Sat Dec 12, 7:30-9pm ET
  ev('Planning', '2026-12-16T19:00:00Z', '2026-12-16T20:00:00Z'),                   // Wed Dec 16, 2-3pm ET
  ev('Year-end review', '2026-12-22T15:00:00Z', '2026-12-22T16:30:00Z'),            // Tue Dec 22, 10-11:30 ET
  ev('Red-eye flight', '2026-12-13T03:00:00Z', '2026-12-13T09:00:00Z'),             // Sat Dec 12 10pm - Sun Dec 13 4am ET
];

const titlesFor = (date: string, view: 'day' | 'week' | 'month', tz: string) =>
  eventsInRange(events, visibleRange(new Date(date), view, tz)).map(e => e.title);

function main(): void {
  /* ------------------------------------------------ the reported weeks --- */

  console.log('three consecutive weeks, Eastern');

  const week1 = '2026-12-09T17:00:00Z';
  const week2 = '2026-12-16T17:00:00Z';
  const week3 = '2026-12-23T17:00:00Z';

  check('Dec 6-12 runs Sunday to Saturday', visibleDayKeys(new Date(week1), 'week', ET),
    ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12']);
  check('its range is midnight to midnight Eastern', visibleRange(new Date(week1), 'week', ET),
    { start: '2026-12-06T05:00:00.000Z', end: '2026-12-13T05:00:00.000Z' });

  check('Dec 6-12 shows only its own events', titlesFor(week1, 'week', ET),
    ['Standup', 'Client call', 'Saturday dinner', 'Red-eye flight']);
  check('Dec 13-19 shows only its own events', titlesFor(week2, 'week', ET),
    ['Planning', 'Red-eye flight']);
  check('Dec 20-26 shows only its own events', titlesFor(week3, 'week', ET),
    ['Year-end review']);
  check('the November meeting is in none of them',
    [week1, week2, week3].some(w => titlesFor(w, 'week', ET).includes('November Vistage Meeting')), false);
  check('and is in its own week', titlesFor('2026-11-18T17:00:00Z', 'week', ET), ['November Vistage Meeting']);

  /* ------------------------------------------------ the request itself --- */

  console.log('the request carries the range');

  const r = visibleRange(new Date(week1), 'week', ET);
  check('start and end are sent to the server', eventsUrl(r.start, r.end),
    '/api/events?start=2026-12-06T05%3A00%3A00.000Z&end=2026-12-13T05%3A00%3A00.000Z');
  check('no range means no query string', eventsUrl(), '/api/events');
  check('other filters are sent too', eventsUrl(undefined, undefined, undefined, undefined, 3, 7),
    '/api/events?organizationId=3&teamId=7');

  /* ---------------------------------------------- placement on the grid --- */

  console.log('placement, Eastern');

  const keys1 = visibleDayKeys(new Date(week1), 'week', ET);
  const placed = layoutEvents(eventsInRange(events, visibleRange(new Date(week1), 'week', ET)), keys1, ET)
    .map(s => ({ title: s.event.title, day: s.dayKey, column: s.dayIndex, top: s.startMinutes, height: s.durationMinutes }));

  check('each event sits on its Eastern day at its Eastern time', placed, [
    { title: 'Standup', day: '2026-12-07', column: 1, top: 9 * 60, height: 30 },
    { title: 'Client call', day: '2026-12-07', column: 1, top: 10 * 60, height: 60 },
    // 00:30 UTC on the 13th is still Saturday evening in New York
    { title: 'Saturday dinner', day: '2026-12-12', column: 6, top: 19 * 60 + 30, height: 90 },
    // runs past midnight: this week gets the part before it
    { title: 'Red-eye flight', day: '2026-12-12', column: 6, top: 22 * 60, height: 120 },
  ]);

  const keys2 = visibleDayKeys(new Date(week2), 'week', ET);
  const carried = layoutEvents(eventsInRange(events, visibleRange(new Date(week2), 'week', ET)), keys2, ET)
    .filter(s => s.event.title === 'Red-eye flight')
    .map(s => ({ day: s.dayKey, column: s.dayIndex, top: s.startMinutes, height: s.durationMinutes, startsHere: s.startsHere }));
  check('and the next week gets the part after midnight',
    carried, [{ day: '2026-12-13', column: 0, top: 0, height: 240, startsHere: false }]);

  check('times are labelled by the Eastern clock',
    [formatClock('2026-12-07T14:00:00Z', ET), formatClock('2026-12-07T14:30:00Z', ET)], ['9:00 AM', '9:30 AM']);

  /* -------------------------------------------- a different timezone --- */

  console.log('the same data in UTC');

  check('in UTC the Saturday dinner belongs to Sunday the 13th, so to the next week',
    [titlesFor(week1, 'week', 'UTC').includes('Saturday dinner'), titlesFor(week2, 'week', 'UTC').includes('Saturday dinner')],
    [false, true]);
  check('and the standup is drawn at 14:00',
    layoutEvents([events[1]], visibleDayKeys(new Date(week1), 'week', 'UTC'), 'UTC').map(s => s.startMinutes), [14 * 60]);

  /* ------------------------------------------------- day and month --- */

  console.log('day and month views');

  check('day view shows that day only', titlesFor('2026-12-07T17:00:00Z', 'day', ET), ['Standup', 'Client call']);
  check('a day is the Eastern day, not the UTC one', dayKey('2026-12-08T03:30:00Z', ET), '2026-12-07');
  check('an empty day shows nothing', titlesFor('2026-12-08T17:00:00Z', 'day', ET), []);

  const monthKeys = visibleDayKeys(new Date(week1), 'month', ET);
  check('month grid covers whole weeks', [monthKeys[0], monthKeys[monthKeys.length - 1], monthKeys.length],
    ['2026-11-29', '2027-01-02', 35]);
  const byDay = eventsByDay(eventsInRange(events, visibleRange(new Date(week1), 'month', ET)), monthKeys, ET);
  check('month view lists events under their Eastern day',
    Object.fromEntries(Object.entries(byDay).map(([k, v]) => [k, v.map(e => e.title)])), {
      '2026-12-07': ['Standup', 'Client call'],
      '2026-12-12': ['Saturday dinner', 'Red-eye flight'],
      '2026-12-13': ['Red-eye flight'],
      '2026-12-16': ['Planning'],
      '2026-12-22': ['Year-end review'],
    });
  check('December does not show the November meeting',
    titlesFor(week1, 'month', ET).includes('November Vistage Meeting'), false);

  /* ----------------------------------------------- header and paging --- */

  console.log('header and navigation');

  check('week label', formatVisibleLabel(new Date(week1), 'week', ET), 'December 6 - 12, 2026');
  check('week label across months', formatVisibleLabel(new Date('2026-12-01T17:00:00Z'), 'week', ET), 'November 29 - December 5, 2026');
  check('week label across years', formatVisibleLabel(new Date('2026-12-30T17:00:00Z'), 'week', ET), 'December 27, 2026 - January 2, 2027');
  check('day label', formatVisibleLabel(new Date('2026-12-07T17:00:00Z'), 'day', ET), 'Monday, December 7, 2026');
  check('month label', formatVisibleLabel(new Date(week1), 'month', ET), 'December 2026');

  const next = shiftDate(new Date(week1), 'week', 1, ET);
  check('Next moves exactly one week', formatVisibleLabel(next, 'week', ET), 'December 13 - 19, 2026');
  check('Previous moves back one week', formatVisibleLabel(shiftDate(new Date(week1), 'week', -1, ET), 'week', ET), 'November 29 - December 5, 2026');
  check('paging by month keeps to the end of a shorter month',
    dayKey(shiftDate(new Date('2027-01-31T17:00:00Z'), 'month', 1, ET), ET), '2027-02-28');

  /* ------------------------------------------------------------- DST --- */

  console.log('daylight saving');

  // US clocks go forward on Sunday 8 March 2026: that day is 23 hours long.
  const dst = visibleRange(new Date('2026-03-10T16:00:00Z'), 'week', ET);
  check('the spring-forward week still starts and ends at Eastern midnight', dst,
    { start: '2026-03-08T05:00:00.000Z', end: '2026-03-15T04:00:00.000Z' });
  check('a 9am meeting after the change is still drawn at 9am',
    layoutEvents([ev('After DST', '2026-03-09T13:00:00Z', '2026-03-09T14:00:00Z')],
      visibleDayKeys(new Date('2026-03-10T16:00:00Z'), 'week', ET), ET).map(s => [s.dayKey, s.startMinutes]),
    [['2026-03-09', 9 * 60]]);
}

// Re-run under other machine timezones: nothing above may depend on the clock
// of whatever runs it (the bug class this replaces).
const self = fileURLToPath(import.meta.url);
if (!process.env.CALENDAR_RANGE_CHILD) {
  main();
  for (const tz of ['UTC', 'America/New_York', 'Asia/Tokyo', 'Pacific/Auckland']) {
    try {
      execFileSync(process.execPath, [...process.execArgv, self], {
        env: { ...process.env, TZ: tz, CALENDAR_RANGE_CHILD: '1' },
        stdio: 'pipe',
      });
      console.log(`  ok    same answers with the machine clock in ${tz}`);
    } catch (err: any) {
      failures++;
      console.error(`  FAIL  machine clock in ${tz}\n${err.stdout?.toString() ?? ''}${err.stderr?.toString() ?? ''}`);
    }
  }
} else {
  main();
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
} else {
  console.log('\nall checks passed');
}
