import { useEffect, useState } from 'react';
import { Bell } from 'lucide-react';
import { useUserSettings, useUpdateSettings } from '@/hooks/useReminders';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { ErrorState } from '@/components/ui/error-state';

/**
 * Settings > Notifications: how the signed-in user wants to be notified.
 *
 * These two switches used to sit under Reminders, while the Notifications tab
 * (admins only) held the Email Service Tester - a diagnostic tool, now under
 * Admin > Email. When a reminder is sent is still set on the Reminders tab.
 */
export default function NotificationPreferences() {
  const settingsQuery = useUserSettings();
  const { data: settings } = settingsQuery;
  const { mutate: updateSettings, isPending } = useUpdateSettings();

  const [emailNotifications, setEmailNotifications] = useState(true);
  const [pushNotifications, setPushNotifications] = useState(true);
  const [isDirty, setIsDirty] = useState(false);

  useEffect(() => {
    if (settings) {
      setEmailNotifications(settings.emailNotifications ?? true);
      setPushNotifications(settings.pushNotifications ?? true);
      setIsDirty(false);
    }
  }, [settings]);

  if (settingsQuery.isError) {
    return (
      <ErrorState
        what="your notification preferences"
        error={settingsQuery.error}
        onRetry={() => settingsQuery.refetch()}
        isRetrying={settingsQuery.isFetching}
      />
    );
  }
  if (settingsQuery.isLoading) return <div>Loading settings...</div>;

  const save = () =>
    updateSettings({ emailNotifications, pushNotifications }, { onSuccess: () => setIsDirty(false) });

  return (
    <Card className="max-w-2xl" data-testid="notification-preferences">
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Bell className="h-5 w-5" />
          Notification Preferences
        </CardTitle>
        <CardDescription>
          Choose how you are reminded about upcoming meetings.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <Label htmlFor="emailNotifications" className="cursor-pointer">Email notifications</Label>
            <p className="text-sm text-neutral-500 dark:text-slate-400">
              Send meeting reminders to your account email.
            </p>
          </div>
          <Switch
            id="emailNotifications"
            checked={emailNotifications}
            onCheckedChange={checked => { setEmailNotifications(checked); setIsDirty(true); }}
          />
        </div>

        <div className="flex items-start justify-between gap-4">
          <div>
            <Label htmlFor="pushNotifications" className="cursor-pointer">Push notifications</Label>
            <p className="text-sm text-neutral-500 dark:text-slate-400">
              Show meeting reminders as notifications on your device.
            </p>
          </div>
          <Switch
            id="pushNotifications"
            checked={pushNotifications}
            onCheckedChange={checked => { setPushNotifications(checked); setIsDirty(true); }}
          />
        </div>

        <p className="text-sm text-neutral-500 dark:text-slate-400">
          These switches apply to meeting reminders; booking confirmations and cancellations are always
          emailed. How long before a meeting you are reminded is set on the Reminders tab.
        </p>

        <div className="flex justify-end">
          <Button onClick={save} disabled={!isDirty || isPending}>
            {isPending ? 'Saving...' : 'Save Changes'}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
