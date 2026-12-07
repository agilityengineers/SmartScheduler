import { useUserSettings, useUpdateSettings, useReminderOptions } from '@/hooks/useReminders';
import { reminderStartPhrase } from '@/lib/reminderText';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Settings } from '@shared/schema';
import { useState, useEffect } from 'react';
import { Calendar as CalendarIcon } from 'lucide-react';

export default function ReminderSettings() {
  const { data: settings, isLoading } = useUserSettings();
  const { mutate: updateSettings, isPending } = useUpdateSettings();
  const reminderOptions = useReminderOptions();
  
  const [defaultReminders, setDefaultReminders] = useState<number[]>([15]);
  const [isDirty, setIsDirty] = useState(false);
  
  // Initialize state from settings
  useEffect(() => {
    if (settings) {
      setDefaultReminders(settings.defaultReminders as number[] || [15]);
      setIsDirty(false);
    }
  }, [settings]);
  
  const handleSave = () => {
    const updatedSettings: Partial<Settings> = {
      defaultReminders,
    };
    
    updateSettings(updatedSettings, {
      onSuccess: () => {
        setIsDirty(false);
      }
    });
  };
  
  const handleReminderChange = (value: string) => {
    const reminderTime = parseInt(value, 10);
    setDefaultReminders([reminderTime]);
    setIsDirty(true);
  };
  
  if (isLoading) {
    return <div>Loading settings...</div>;
  }

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Reminder Settings</CardTitle>
          <CardDescription>
            Configure how and when you would like to be reminded about upcoming events
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <div className="space-y-4">
            <h3 className="text-sm font-medium">Default Reminder Time</h3>
            <p className="text-sm text-neutral-500">
              This will be used for all new events unless specified otherwise
            </p>
            <Select
              value={defaultReminders[0]?.toString() || "15"}
              onValueChange={handleReminderChange}
            >
              <SelectTrigger className="w-full sm:w-[250px]">
                <SelectValue placeholder="Select reminder time" />
              </SelectTrigger>
              <SelectContent>
                {reminderOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value.toString()}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          
          <p className="text-sm text-neutral-500 pt-4 border-t border-neutral-200">
            Whether reminders reach you by email or as push notifications is set on the Notifications tab.
          </p>

          {isDirty && (
            <div className="pt-4 flex justify-end">
              <Button onClick={handleSave} disabled={isPending}>
                {isPending ? 'Saving...' : 'Save Changes'}
              </Button>
            </div>
          )}
        </CardContent>
      </Card>
      
      <Card>
        <CardHeader>
          <CardTitle>Reminder Examples</CardTitle>
          <CardDescription>
            Here's how your reminders will appear
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="p-4 border rounded-lg bg-neutral-50">
            <h4 className="font-medium mb-2">Email Notification Example</h4>
            <div className="border rounded bg-white p-3 text-sm">
              <p className="font-medium">Meeting Reminder: Team Standup</p>
              <p className="text-neutral-600 mt-1">
                Your meeting "Team Standup" is scheduled to start {reminderStartPhrase(defaultReminders[0] ?? 15)}.
              </p>
              <p className="text-neutral-600 mt-2">
                Time: 9:00 - 10:00 AM<br />
                Location: Google Meet
              </p>
              <div className="mt-3 pt-3 border-t border-neutral-200">
                <Button size="sm" variant="outline">View Event</Button>
              </div>
            </div>
          </div>
          
          <div className="p-4 border rounded-lg bg-neutral-50">
            <h4 className="font-medium mb-2">Push Notification Example</h4>
            <div className="border rounded bg-white p-3 flex items-start space-x-3 text-sm">
              <CalendarIcon className="h-5 w-5 text-primary mt-1" />
              <div>
                <p className="font-medium">Team Standup</p>
                <p className="text-neutral-600">
                  Starts {reminderStartPhrase(defaultReminders[0] ?? 15)}
                </p>
              </div>
            </div>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}
