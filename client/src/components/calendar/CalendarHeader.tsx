import { Button } from '@/components/ui/button';
import { 
  Select, 
  SelectContent, 
  SelectItem, 
  SelectTrigger, 
  SelectValue 
} from '@/components/ui/select';
import { popularTimeZones } from '@/lib/timeZoneUtils';
import { formatVisibleLabel, shiftDate } from '@/lib/calendarRange';
import { ChevronLeft, ChevronRight } from 'lucide-react';

interface CalendarHeaderProps {
  currentDate: Date;
  onDateChange: (date: Date) => void;
  onViewChange: (view: 'day' | 'week' | 'month') => void;
  onTimeZoneChange: (timeZoneId: string) => void;
  currentView: 'day' | 'week' | 'month';
  currentTimeZone: string;
}

export default function CalendarHeader({
  currentDate,
  onDateChange,
  onViewChange,
  onTimeZoneChange,
  currentView = 'week',
  currentTimeZone = 'UTC',
}: CalendarHeaderProps) {
  // Label and navigation follow the calendar of the selected timezone, the
  // same one the grid below is drawn in.
  const formattedDateRange = formatVisibleLabel(currentDate, currentView, currentTimeZone);

  const handlePrevious = () => onDateChange(shiftDate(currentDate, currentView, -1, currentTimeZone));
  const handleNext = () => onDateChange(shiftDate(currentDate, currentView, 1, currentTimeZone));

  // The user's stored timezone may not be one of the common ones listed.
  const timeZoneOptions = popularTimeZones.some(tz => tz.id === currentTimeZone)
    ? popularTimeZones
    : [{ id: currentTimeZone, name: currentTimeZone, offset: '' }, ...popularTimeZones];

  const handleToday = () => {
    onDateChange(new Date());
  };

  return (
    <div className="border-b border-neutral-300 p-4 flex items-center justify-between bg-white">
      <div className="flex items-center space-x-2">
        <Button variant="ghost" size="icon" onClick={handlePrevious}>
          <ChevronLeft className="h-5 w-5" />
        </Button>
        <Button variant="ghost" size="icon" onClick={handleNext}>
          <ChevronRight className="h-5 w-5" />
        </Button>
        <h2 className="text-lg font-semibold text-neutral-700 ml-2" data-testid="calendar-range-label">
          {formattedDateRange}
        </h2>
        <Button 
          variant="outline" 
          size="sm" 
          className="ml-4 px-3 py-1 text-sm text-neutral-600 border border-neutral-300 rounded-md hover:bg-neutral-100"
          onClick={handleToday}
        >
          Today
        </Button>
      </div>
      
      <div className="flex items-center space-x-3">
        <div className="relative hidden md:block">
          <Select
            value={currentView}
            onValueChange={onViewChange}
          >
            <SelectTrigger className="w-[120px]">
              <SelectValue placeholder="View" />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="day">Day</SelectItem>
              <SelectItem value="week">Week</SelectItem>
              <SelectItem value="month">Month</SelectItem>
            </SelectContent>
          </Select>
        </div>
        
        <div className="relative hidden md:block">
          <Select
            value={currentTimeZone}
            onValueChange={onTimeZoneChange}
          >
            <SelectTrigger className="w-[180px]" data-testid="calendar-timezone">
              <SelectValue placeholder="Time Zone" />
            </SelectTrigger>
            <SelectContent>
              {timeZoneOptions.map((tz) => (
                <SelectItem key={tz.id} value={tz.id}>
                  {tz.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
    </div>
  );
}
