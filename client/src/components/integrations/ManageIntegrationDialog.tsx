import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, Star, Unplug } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { useToast } from '@/hooks/use-toast';
import { apiRequest } from '@/lib/queryClient';
import { useSyncCalendar, useSetPrimaryCalendar } from '@/hooks/useCalendarIntegration';
import {
  activeIntegrations, describeLastSynced, integrationHealth, isSyncedType, type IntegrationView,
} from '@/lib/integrationStatus';

export type ManageableType = 'google' | 'outlook' | 'ical' | 'icloud' | 'zoom';

const PROVIDER_NAMES: Record<ManageableType, string> = {
  google: 'Google Calendar',
  outlook: 'Outlook Calendar',
  ical: 'iCalendar',
  icloud: 'iCloud Calendar',
  zoom: 'Zoom',
};

interface ManageIntegrationDialogProps {
  type: ManageableType;
  integrations: IntegrationView[] | undefined;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Starts the provider's connect flow (also used to reconnect). */
  onConnect: () => void;
}

/**
 * Manage view for a connected provider: what is connected, whether it is
 * actually syncing, which calendars are checked for conflicts, and the
 * re-sync / reconnect / disconnect actions.
 *
 * "Manage" used to reopen the Connect dialog, which left no way to see sync
 * status or to disconnect.
 */
export function ManageIntegrationDialog({ type, integrations, open, onOpenChange, onConnect }: ManageIntegrationDialogProps) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const provider = PROVIDER_NAMES[type];
  const isCalendar = isSyncedType(type);
  const mine = activeIntegrations(integrations, type);

  const [confirmDisconnect, setConfirmDisconnect] = useState<IntegrationView | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  // The calendar hooks are typed to calendar providers; Zoom never syncs.
  const calendarType = (isCalendar ? type : 'google') as 'google' | 'outlook' | 'ical' | 'icloud';
  const sync = useSyncCalendar(calendarType);
  const setPrimary = useSetPrimaryCalendar(calendarType);

  const disconnect = useMutation({
    mutationFn: async (integration: IntegrationView) => {
      const res = await apiRequest('POST', `/api/integrations/${type}/disconnect/${integration.id}`, {});
      return res.json();
    },
    onSuccess: () => {
      toast({ title: `${provider} disconnected` });
      queryClient.invalidateQueries({ queryKey: ['/api/integrations'] });
      queryClient.invalidateQueries({ queryKey: ['/api/events'] });
    },
    onError: (error: Error) => {
      toast({ title: `Could not disconnect ${provider}`, description: error.message, variant: 'destructive' });
    },
    onSettled: () => setConfirmDisconnect(null),
  });

  const handleSync = (integration: IntegrationView) => {
    setBusyId(integration.id);
    sync.mutate(integration.id, { onSettled: () => setBusyId(null) });
  };

  const conflictCalendars = mine.filter(i => integrationHealth(i) !== 'reconnect');

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Manage {provider}</DialogTitle>
            <DialogDescription>
              {isCalendar
                ? 'Sync status, the calendars checked for conflicts, and connection settings.'
                : 'Connection status and settings.'}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {mine.length === 0 && (
              <p className="text-sm text-muted-foreground">Nothing is connected.</p>
            )}

            {mine.map(integration => {
              const health = integrationHealth(integration);
              const syncing = busyId === integration.id && sync.isPending;
              const problem = integration.syncError || (health !== 'healthy' ? integration.error : null);

              return (
                <div
                  key={integration.id}
                  className="rounded-lg border p-4 space-y-3"
                  data-testid={`manage-integration-${integration.id}`}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="font-medium truncate">
                        {integration.name || provider}
                        {integration.isPrimary && (
                          <Star className="inline ml-2 h-3.5 w-3.5 text-amber-500" aria-label="Primary" />
                        )}
                      </p>
                      {integration.calendarId && integration.calendarId !== 'primary' && (
                        <p className="text-xs text-muted-foreground truncate">{integration.calendarId}</p>
                      )}
                    </div>
                    {health === 'healthy' && (
                      <Badge variant="outline" className="shrink-0 border-green-300 text-green-700">
                        <CheckCircle2 className="mr-1 h-3.5 w-3.5" />
                        {isCalendar ? 'Syncing' : 'Connected'}
                      </Badge>
                    )}
                    {health === 'failing' && (
                      <Badge variant="outline" className="shrink-0 border-amber-300 text-amber-700">
                        <AlertTriangle className="mr-1 h-3.5 w-3.5" />
                        Sync failing
                      </Badge>
                    )}
                    {health === 'reconnect' && (
                      <Badge variant="destructive" className="shrink-0">
                        <AlertTriangle className="mr-1 h-3.5 w-3.5" />
                        Reconnect needed
                      </Badge>
                    )}
                  </div>

                  {isCalendar && (
                    <p
                      className="text-sm text-muted-foreground"
                      title={integration.lastSynced ? new Date(integration.lastSynced).toLocaleString() : undefined}
                    >
                      {describeLastSynced(integration.lastSynced)}
                      {integration.lastSynced && ` (${new Date(integration.lastSynced).toLocaleString()})`}
                    </p>
                  )}

                  {problem && (
                    <p className="text-sm text-amber-700 dark:text-amber-400 break-words" role="alert">
                      {problem}
                    </p>
                  )}

                  {health === 'reconnect' && (
                    <p className="text-sm text-muted-foreground">
                      Until this calendar is reconnected, its events are not checked when people book with you.
                    </p>
                  )}

                  <div className="flex flex-wrap gap-2">
                    {health === 'reconnect' && (type === 'google' || type === 'outlook') && (
                      <Button size="sm" onClick={onConnect}>Reconnect</Button>
                    )}
                    {isCalendar && health !== 'reconnect' && (
                      <Button size="sm" variant="outline" disabled={syncing} onClick={() => handleSync(integration)}>
                        {syncing
                          ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                          : <RefreshCw className="mr-2 h-4 w-4" />}
                        {syncing ? 'Syncing…' : 'Re-sync now'}
                      </Button>
                    )}
                    {isCalendar && health !== 'reconnect' && !integration.isPrimary && mine.length > 1 && (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={setPrimary.isPending}
                        onClick={() => setPrimary.mutate(integration.id)}
                      >
                        Make primary
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="text-red-600 hover:text-red-700"
                      onClick={() => setConfirmDisconnect(integration)}
                    >
                      <Unplug className="mr-2 h-4 w-4" />
                      Disconnect
                    </Button>
                  </div>
                </div>
              );
            })}

            {isCalendar && (
              <div className="rounded-lg bg-muted/50 p-4 text-sm space-y-1" data-testid="conflict-calendars">
                <p className="font-medium">Calendars checked for conflicts</p>
                {conflictCalendars.length > 0 ? (
                  <>
                    <ul className="list-disc pl-5 text-muted-foreground">
                      {conflictCalendars.map(i => (
                        <li key={i.id} className="break-words">
                          {i.name || provider}
                          {i.calendarId && i.calendarId !== 'primary' ? ` (${i.calendarId})` : ''}
                        </li>
                      ))}
                    </ul>
                    <p className="text-muted-foreground">
                      Times you are busy on these calendars are not offered on your booking pages.
                    </p>
                  </>
                ) : (
                  <p className="text-muted-foreground">
                    None. Your booking pages are not being checked against {provider}.
                  </p>
                )}
              </div>
            )}
          </div>

          <DialogFooter className="gap-2 sm:justify-between">
            {type !== 'zoom' ? (
              <Button variant="outline" onClick={onConnect}>Connect another</Button>
            ) : <span />}
            <Button onClick={() => onOpenChange(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog open={!!confirmDisconnect} onOpenChange={(o) => { if (!o) setConfirmDisconnect(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect {confirmDisconnect?.name || provider}?</AlertDialogTitle>
            <AlertDialogDescription>
              {isCalendar
                ? 'Its events will be removed from SmartScheduler and it will no longer be checked for conflicts when people book with you. Events in the calendar itself are not affected.'
                : `${provider} meetings will no longer be created for new bookings.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={disconnect.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-red-600 hover:bg-red-700"
              disabled={disconnect.isPending}
              onClick={(e) => {
                e.preventDefault();
                if (confirmDisconnect) disconnect.mutate(confirmDisconnect);
              }}
            >
              {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
