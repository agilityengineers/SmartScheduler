import { useEffect, useMemo, useState } from 'react';
import { formatDistanceToNow } from 'date-fns';
import { AlertTriangle, Loader2, RefreshCw } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox } from '@/components/ui/checkbox';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { useToast } from '@/hooks/use-toast';
import {
  startOAuthConnect,
  useCalendarIntegrations,
  useDisconnectCalendar,
  useIntegrationCalendars,
  useSaveCalendarSelection,
  useSetPrimaryCalendar,
  useSyncCalendar,
  type IntegrationSummary,
  type ManageableIntegrationType,
} from '@/hooks/useCalendarIntegration';

interface CalendarManageDialogProps {
  type: ManageableIntegrationType;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Opens the flow that adds a new account of this type. */
  onConnectAnother: () => void;
}

const LABELS: Record<ManageableIntegrationType, string> = {
  google: 'Google Calendar',
  outlook: 'Outlook Calendar',
  icloud: 'iCloud Calendar',
  ical: 'iCalendar',
  zoom: 'Zoom',
};

const isOAuthType = (type: ManageableIntegrationType): type is 'google' | 'outlook' | 'zoom' =>
  type === 'google' || type === 'outlook' || type === 'zoom';

const hasCalendarPicker = (type: ManageableIntegrationType) => type === 'google' || type === 'outlook';

/** Accounts worth showing: working ones, and ones waiting for the user to sign in again. */
export function manageableIntegrations(
  integrations: IntegrationSummary[] | undefined,
  type: ManageableIntegrationType
): IntegrationSummary[] {
  return (integrations || []).filter(
    integration => integration.type === type && (integration.isConnected || integration.needsReconnect)
  );
}

/**
 * What "Manage" opens for a connected integration: which account is connected,
 * whether it is healthy, which of its calendars block availability and which
 * one receives bookings, and Disconnect / Reconnect.
 */
export function CalendarManageDialog({ type, open, onOpenChange, onConnectAnother }: CalendarManageDialogProps) {
  const { data: integrations } = useCalendarIntegrations();
  const accounts = manageableIntegrations(integrations, type);
  const label = LABELS[type];
  const connectedCount = accounts.filter(account => account.isConnected).length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[560px] max-h-[85vh] overflow-y-auto" data-testid={`manage-dialog-${type}`}>
        <DialogHeader>
          <DialogTitle>Manage {label}</DialogTitle>
          <DialogDescription>
            {type === 'zoom'
              ? 'The Zoom account SmartScheduler creates meetings with.'
              : hasCalendarPicker(type)
                ? 'Choose which calendars block your availability and where new bookings are added.'
                : 'The calendars SmartScheduler reads to keep your availability accurate.'}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-2">
          {accounts.length === 0 ? (
            <p className="text-sm text-neutral-500 dark:text-slate-400">
              No {label} account is connected.
            </p>
          ) : (
            accounts.map(account => (
              <AccountSection
                key={account.id}
                account={account}
                type={type}
                canChoosePrimary={connectedCount > 1}
              />
            ))
          )}
        </div>

        <DialogFooter className="gap-2 sm:justify-between">
          <Button variant="outline" onClick={onConnectAnother}>
            {accounts.length === 0 ? `Connect ${label}` : 'Connect another account'}
          </Button>
          <Button onClick={() => onOpenChange(false)}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AccountSection({
  account,
  type,
  canChoosePrimary,
}: {
  account: IntegrationSummary;
  type: ManageableIntegrationType;
  canChoosePrimary: boolean;
}) {
  const { toast } = useToast();
  const sync = useSyncCalendar(type, account.id);
  const disconnect = useDisconnectCalendar(type, account.id);
  const setPrimary = useSetPrimaryCalendar(type);
  const [confirmingDisconnect, setConfirmingDisconnect] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);

  const label = LABELS[type];
  const connected = !!account.isConnected;
  const hasSyncError = connected && account.status === 'error';

  const handleReconnect = async () => {
    if (!isOAuthType(type)) return;
    try {
      setReconnecting(true);
      await startOAuthConnect(type, account.name || undefined);
    } catch (error) {
      setReconnecting(false);
      toast({
        title: `Could not reconnect ${label}`,
        description: error instanceof Error ? error.message : 'Please try again.',
        variant: 'destructive',
      });
    }
  };

  return (
    <section
      className="rounded-lg border border-neutral-200 dark:border-slate-800 p-4 space-y-3"
      data-testid={`integration-account-${account.id}`}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium text-neutral-900 dark:text-white truncate" data-testid="integration-account-name">
            {account.accountEmail || account.name || label}
          </p>
          {account.accountEmail && account.name && account.name !== account.accountEmail && (
            <p className="text-sm text-neutral-500 dark:text-slate-400 truncate">{account.name}</p>
          )}
          <p className="text-xs text-neutral-500 dark:text-slate-400 mt-1">
            {account.lastSynced
              ? `${type === 'zoom' ? 'Last checked' : 'Last synced'} ${formatDistanceToNow(new Date(account.lastSynced), { addSuffix: true })}`
              : type === 'zoom' ? 'Not checked yet' : 'Not synced yet'}
          </p>
        </div>
        <div className="flex flex-wrap justify-end gap-1 shrink-0">
          {account.isPrimary && connected && <Badge variant="secondary">Primary</Badge>}
          {connected ? (
            hasSyncError
              ? <Badge variant="destructive">Sync problem</Badge>
              : <Badge className="bg-green-600 hover:bg-green-600">Connected</Badge>
          ) : (
            <Badge variant="destructive">Reconnect needed</Badge>
          )}
        </div>
      </div>

      {(!connected || hasSyncError) && (
        <div className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 dark:border-amber-900 dark:bg-amber-950/30 p-3">
          <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0 text-amber-600 dark:text-amber-400" />
          <div className="text-sm text-amber-900 dark:text-amber-200">
            <p>
              {!connected
                ? `${label} stopped accepting this connection, so ${type === 'zoom' ? 'meetings are not being created' : 'your events are not syncing and are not blocking booking slots'}. Sign in again to restore it.`
                : `The last ${type === 'zoom' ? 'check' : 'sync'} did not complete. SmartScheduler will keep retrying.`}
            </p>
            {account.error && <p className="mt-1 text-xs opacity-80 break-words">{account.error}</p>}
          </div>
        </div>
      )}

      {connected && hasCalendarPicker(type) && <CalendarPicker integrationId={account.id} />}

      {confirmingDisconnect ? (
        <div className="rounded-md border border-red-200 bg-red-50 dark:border-red-900 dark:bg-red-950/30 p-3 space-y-3">
          <p className="text-sm text-red-900 dark:text-red-200">
            {type === 'zoom'
              ? 'Booking links set to Zoom will stop getting meeting links until you connect again.'
              : `Events imported from this account are removed from SmartScheduler and stop blocking your booking slots. Nothing is deleted from ${label} itself.`}
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" onClick={() => setConfirmingDisconnect(false)} disabled={disconnect.isPending}>
              Keep connected
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={disconnect.isPending}
              onClick={() => disconnect.mutate(account.id, { onSettled: () => setConfirmingDisconnect(false) })}
            >
              {disconnect.isPending ? 'Disconnecting…' : 'Disconnect'}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-end gap-2">
          {connected && canChoosePrimary && !account.isPrimary && (
            <Button variant="ghost" size="sm" disabled={setPrimary.isPending} onClick={() => setPrimary.mutate(account.id)}>
              Make primary
            </Button>
          )}
          {connected && (
            <Button variant="outline" size="sm" disabled={sync.isPending} onClick={() => sync.mutate(account.id)}>
              {sync.isPending
                ? <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                : <RefreshCw className="mr-2 h-4 w-4" />}
              {type === 'zoom' ? 'Test connection' : 'Sync now'}
            </Button>
          )}
          {!connected && isOAuthType(type) && (
            <Button size="sm" disabled={reconnecting} onClick={handleReconnect}>
              {reconnecting ? 'Redirecting…' : 'Reconnect'}
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            className="text-red-600 hover:text-red-700 dark:text-red-400"
            onClick={() => setConfirmingDisconnect(true)}
          >
            {connected ? 'Disconnect' : 'Remove'}
          </Button>
        </div>
      )}
    </section>
  );
}

/** Which calendars of one account block availability, and which one gets bookings. */
function CalendarPicker({ integrationId }: { integrationId: number }) {
  const { data, isLoading, error } = useIntegrationCalendars(integrationId);
  const save = useSaveCalendarSelection(integrationId);
  const [conflictIds, setConflictIds] = useState<string[]>([]);
  const [writeId, setWriteId] = useState<string>('');

  useEffect(() => {
    if (!data) return;
    setConflictIds(data.conflictCalendarIds);
    setWriteId(data.writeCalendarId || '');
  }, [data]);

  const writable = useMemo(() => (data?.calendars || []).filter(calendar => calendar.canWrite), [data]);

  if (isLoading) {
    return (
      <div className="flex items-center gap-2 text-sm text-neutral-500 dark:text-slate-400">
        <Loader2 className="h-4 w-4 animate-spin" /> Loading calendars…
      </div>
    );
  }

  if (error || !data) {
    return (
      <p className="text-sm text-red-600 dark:text-red-400">
        Could not load this account's calendars{error instanceof Error ? `: ${error.message}` : '.'}
      </p>
    );
  }

  const sameSelection =
    writeId === (data.writeCalendarId || '') &&
    conflictIds.length === data.conflictCalendarIds.length &&
    conflictIds.every(id => data.conflictCalendarIds.includes(id));

  const toggle = (id: string, checked: boolean) =>
    setConflictIds(current => (checked ? Array.from(new Set([...current, id])) : current.filter(c => c !== id)));

  return (
    <div className="space-y-4" data-testid="calendar-picker">
      <div className="space-y-2">
        <Label>Check for conflicts</Label>
        <p className="text-xs text-neutral-500 dark:text-slate-400">
          Events on the selected calendars make those times unavailable on your booking links.
        </p>
        <div className="space-y-2 pt-1">
          {data.calendars.map(calendar => {
            const inputId = `conflict-${integrationId}-${calendar.id}`;
            return (
              <div key={calendar.id} className="flex items-center gap-2">
                <Checkbox
                  id={inputId}
                  checked={conflictIds.includes(calendar.id)}
                  onCheckedChange={checked => toggle(calendar.id, checked === true)}
                />
                <label htmlFor={inputId} className="text-sm text-neutral-800 dark:text-slate-200 cursor-pointer truncate">
                  {calendar.name}
                </label>
                {calendar.primary && <Badge variant="outline" className="text-[10px]">Default</Badge>}
                {!calendar.canWrite && <Badge variant="outline" className="text-[10px]">Read-only</Badge>}
              </div>
            );
          })}
        </div>
        {conflictIds.length === 0 && (
          <p className="text-xs text-red-600 dark:text-red-400">Select at least one calendar to check for conflicts.</p>
        )}
      </div>

      <div className="space-y-2">
        <Label htmlFor={`write-${integrationId}`}>Add new bookings to</Label>
        <Select value={writeId} onValueChange={setWriteId}>
          <SelectTrigger id={`write-${integrationId}`}>
            <SelectValue placeholder="Choose a calendar" />
          </SelectTrigger>
          <SelectContent>
            {writable.map(calendar => (
              <SelectItem key={calendar.id} value={calendar.id}>{calendar.name}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <div className="flex justify-end">
        <Button
          size="sm"
          disabled={sameSelection || conflictIds.length === 0 || !writeId || save.isPending}
          onClick={() => save.mutate({ conflictCalendarIds: conflictIds, writeCalendarId: writeId })}
        >
          {save.isPending ? 'Saving…' : 'Save calendars'}
        </Button>
      </div>
    </div>
  );
}
