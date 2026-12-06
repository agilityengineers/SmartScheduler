import { useMemo } from 'react';
import { useEvents, getEventColor } from '@/hooks/useEvents';
import { SHORT_DAYS, HOURS_IN_DAY } from '@/lib/calendar-utils';
import { Event } from '@shared/schema';
import { format, getDate, isSameMonth } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { Calendar as DatePickerCalendar } from '@/components/ui/calendar';
import { useIsMobile } from '@/hooks/use-mobile';
import MobileDayView from './MobileDayView';
import {
  dayKey, eventsByDay, eventsInRange, formatClock, layoutEvents, startOfDayKey,
  visibleDayKeys, visibleRange, type EventSegment,
} from '@/lib/calendarRange';

interface CalendarProps {
  currentDate: Date;
  timeZone: string;
  onEventClick: (event: Event) => void;
  onDateChange?: (date: Date) => void;
  currentView?: 'day' | 'week' | 'month';
  organizationId?: number | null;
  teamId?: number | null;
}

export default function Calendar({ currentDate, timeZone, onEventClick, onDateChange, currentView = 'week', organizationId, teamId }: CalendarProps) {
  const isMobile = useIsMobile();

  // The days on screen, as calendar days in the chosen timezone. The same
  // range drives the request and the drawing, so a week can only ever show
  // that week's events.
  const dayKeys = useMemo(
    () => visibleDayKeys(currentDate, currentView, timeZone),
    [currentDate, currentView, timeZone]
  );
  const range = useMemo(
    () => visibleRange(currentDate, currentView, timeZone),
    [currentDate, currentView, timeZone]
  );

  const { data: fetchedEvents = [], isLoading } = useEvents(
    range.start,
    range.end,
    undefined,
    undefined,
    organizationId || undefined,
    teamId || undefined
  );

  // Filter again here: whatever the server returns, nothing outside the
  // visible range is ever drawn.
  const events = useMemo(() => eventsInRange(fetchedEvents, range), [fetchedEvents, range]);
  const segments = useMemo(() => layoutEvents(events, dayKeys, timeZone), [events, dayKeys, timeZone]);
  const eventsByDate = useMemo(() => eventsByDay(events, dayKeys, timeZone), [events, dayKeys, timeZone]);

  const todayKey = dayKey(new Date(), timeZone);
  const noonOf = (key: string) => new Date(startOfDayKey(key, timeZone).getTime() + 12 * 60 * 60 * 1000);

  const weekDays = dayKeys.map((key, index) => ({
    key,
    name: SHORT_DAYS[index % 7],
    date: Number(key.slice(8)),
    isToday: key === todayKey,
  }));

  // One event block. `columns` is the number of day columns in the grid.
  const renderSegment = (segment: EventSegment<Event>, columns: 1 | 7) => {
    const { event } = segment;
    const color = getEventColor(event.calendarType || 'default');
    const left = columns === 1
      ? 'calc(80px + 5px)'
      : `calc(80px + (100% - 80px) * ${segment.dayIndex} / 7 + 5px)`;
    const width = columns === 1
      ? 'calc(100% - 80px - 10px)'
      : 'calc((100% - 80px) / 7 - 10px)';

    return (
      <div
        key={`${event.id}-${segment.dayKey}`}
        onClick={() => onEventClick(event)}
        data-testid="calendar-event"
        data-day={segment.dayKey}
        className={`calendar-event ${color.bg} ${color.text} ${color.border} cursor-pointer`}
        style={{
          position: 'absolute',
          // 60px header row, then one pixel per minute
          top: `${60 + segment.startMinutes}px`,
          left,
          width,
          height: `${Math.max(segment.durationMinutes, 15)}px`,
          borderRadius: '4px',
          padding: '4px 8px',
          fontSize: '12px',
          overflow: 'hidden',
          zIndex: 10
        }}
      >
        <div className="font-medium">{event.title}</div>
        <div className="text-xs">
          {formatClock(event.startTime, timeZone)} - {formatClock(event.endTime, timeZone)}
        </div>
        <div className="absolute inset-0 bg-primary/5 opacity-0 hover:opacity-100 transition-opacity cursor-pointer flex items-center justify-center">
          <span className="text-sm text-primary font-medium">Click to view details</span>
        </div>
      </div>
    );
  };

  // Day view - shows events for the selected day
  const renderDayView = () => {
    return (
      <div className="flex-1 overflow-auto">
        <div className="calendar-grid min-w-full relative" style={{ 
          display: 'grid',
          gridTemplateColumns: '80px 1fr',
          gridTemplateRows: '60px repeat(24, 60px)'
        }}>
          {/* Time Labels */}
          <div className="sticky left-0 z-10 bg-white border-r border-neutral-300">
            <div className="h-[60px]"></div>
            {HOURS_IN_DAY.map((hour) => (
              <div 
                key={hour} 
                className="h-[60px] pr-2 text-right text-sm text-neutral-500 relative"
              >
                <span className="absolute right-2 -top-2">
                  {hour === 0 ? '12' : (hour > 12 ? hour - 12 : hour)} {hour >= 12 ? 'PM' : 'AM'}
                </span>
              </div>
            ))}
          </div>

          {/* Day Header */}
          <div 
            className="h-[60px] border-b border-neutral-300 flex flex-col justify-center items-center text-sm font-medium"
          >
            <div className="text-neutral-600">{formatInTimeZone(noonOf(dayKeys[0]), timeZone, 'EEEE')}</div>
            <div 
              className="text-xl font-semibold text-primary bg-blue-50 w-8 h-8 rounded-full flex items-center justify-center"
            >
              {Number(dayKeys[0].slice(8))}
            </div>
          </div>

          {/* Calendar Cells */}
          {HOURS_IN_DAY.map((hour) => (
            <div 
              key={`${hour}`} 
              className="time-slot relative border-t border-neutral-300 p-[8px]"
              style={{ gridRow: hour + 2, gridColumn: 2 }}
            />
          ))}

          {/* Events */}
          {!isLoading && segments.map(segment => renderSegment(segment, 1))}
        </div>
      </div>
    );
  };

  // Week view - shows events for the entire week
  const renderWeekView = () => {
    return (
      <div className="flex-1 overflow-auto">
        <div className="calendar-grid min-w-full relative" style={{ 
          display: 'grid',
          gridTemplateColumns: '80px repeat(7, 1fr)',
          gridTemplateRows: '60px repeat(24, 60px)'
        }}>
          {/* Time Labels */}
          <div className="sticky left-0 z-10 bg-white border-r border-neutral-300">
            <div className="h-[60px]"></div>
            {HOURS_IN_DAY.map((hour) => (
              <div 
                key={hour} 
                className="h-[60px] pr-2 text-right text-sm text-neutral-500 relative"
              >
                <span className="absolute right-2 -top-2">
                  {hour === 0 ? '12' : (hour > 12 ? hour - 12 : hour)} {hour >= 12 ? 'PM' : 'AM'}
                </span>
              </div>
            ))}
          </div>

          {/* Days Header */}
          {weekDays.map((day, index) => (
            <div 
              key={day.key} 
              data-testid="calendar-day-header"
              data-day={day.key}
              className="h-[60px] border-b border-neutral-300 flex flex-col justify-center items-center text-sm font-medium"
            >
              <div className="text-neutral-600">{day.name}</div>
              <div 
                className={`text-xl font-semibold ${
                  day.isToday 
                    ? 'text-primary bg-blue-50 w-8 h-8 rounded-full flex items-center justify-center' 
                    : 'text-neutral-700'
                }`}
              >
                {day.date}
              </div>
            </div>
          ))}

          {/* Calendar Cells */}
          {HOURS_IN_DAY.map((hour) => (
            Array.from({ length: 7 }, (_, day) => (
              <div 
                key={`${hour}-${day}`} 
                className="time-slot relative border-t border-neutral-300 p-[8px]"
                style={{ gridRow: hour + 2, gridColumn: day + 2 }}
              />
            ))
          ))}

          {/* Events */}
          {!isLoading && segments.map(segment => renderSegment(segment, 7))}
        </div>
      </div>
    );
  };

  // Month view - shows a calendar with events
  const renderMonthView = () => {
    // react-day-picker works in the browser's own clock, so hand it a local
    // date that names the same calendar day as the one selected in `timeZone`.
    const selectedKey = dayKey(currentDate, timeZone);
    const [year, month, day] = selectedKey.split('-').map(Number);
    const monthAnchor = new Date(year, month - 1, day);

    return (
      <div className="flex-1 overflow-auto p-4">
        <div className="bg-white rounded-lg shadow-sm">
          <DatePickerCalendar
            mode="single"
            selected={monthAnchor}
            month={monthAnchor}
            showOutsideDays={true}
            classNames={{
              day: "h-14 w-full p-0 font-normal aria-selected:opacity-100 rounded-none relative"
            }}
            components={{
              Day: (props: any) => {
                const date = props.date;
                const dateStr = format(date, 'yyyy-MM-dd');
                const dayEvents = eventsByDate[dateStr] || [];
                const isActive = dateStr === selectedKey;
                const isCurrentMonth = isSameMonth(date, monthAnchor);

                return (
                  <div 
                    className={`h-full w-full border border-neutral-200 hover:bg-neutral-50 transition-colors
                      ${isActive ? 'bg-blue-50' : ''} 
                      ${!isCurrentMonth ? 'opacity-40' : ''}`}
                    onClick={() => props.onClick && props.onClick(date)}
                  >
                    <div className="p-1">
                      <div className={`text-right mb-1 ${isActive ? 'font-bold' : ''}`}>
                        {getDate(date)}
                      </div>
                      <div className="space-y-1 max-h-[70px] overflow-hidden">
                        {dayEvents.slice(0, 3).map((event, idx) => (
                          <div 
                            key={event.id}
                            onClick={(e) => {
                              e.stopPropagation();
                              onEventClick(event);
                            }}
                            className={`text-xs truncate rounded px-1 py-0.5 ${getEventColor(event.calendarType || 'default').bg} ${getEventColor(event.calendarType || 'default').text}`}
                          >
                            {event.title}
                          </div>
                        ))}
                        {dayEvents.length > 3 && (
                          <div className="text-xs text-neutral-600 pl-1">
                            +{dayEvents.length - 3} more
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              }
            }}
          />
        </div>
      </div>
    );
  };

  // On mobile, always use MobileDayView for better UX
  if (isMobile) {
    return (
      <MobileDayView
        currentDate={currentDate}
        timeZone={timeZone}
        onEventClick={onEventClick}
        onDateChange={onDateChange || (() => {})}
        organizationId={organizationId}
        teamId={teamId}
      />
    );
  }

  // Desktop: Render the appropriate view based on currentView prop
  switch (currentView) {
    case 'day':
      return renderDayView();
    case 'month':
      return renderMonthView();
    case 'week':
    default:
      return renderWeekView();
  }
}