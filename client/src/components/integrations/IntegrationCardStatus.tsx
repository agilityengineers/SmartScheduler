import { AlertTriangle, Check, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cardStatus, describeLastSynced, type IntegrationView } from '@/lib/integrationStatus';

interface IntegrationCardStatusProps {
  type: string;
  integrations: IntegrationView[] | undefined;
  onConnect: () => void;
  onManage: () => void;
}

/**
 * Status line and action button for a provider card.
 *
 * "Connected" used to be the only thing a card could say, so a calendar that
 * had not synced for months looked identical to a healthy one. The card now
 * shows when the calendar last synced and, when sync is failing, why.
 */
export function IntegrationCardStatus({ type, integrations, onConnect, onManage }: IntegrationCardStatusProps) {
  const status = cardStatus(integrations, type);
  const connected = status.health !== null;
  const attention = status.health === 'failing' || status.health === 'reconnect';

  return (
    <div className="space-y-2" data-testid={`integration-status-${type}`}>
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center min-w-0">
          {!connected ? (
            <X className="mr-2 h-5 w-5 shrink-0 text-red-500" />
          ) : attention ? (
            <AlertTriangle className="mr-2 h-5 w-5 shrink-0 text-amber-500" />
          ) : (
            <Check className="mr-2 h-5 w-5 shrink-0 text-green-500" />
          )}
          <span className={attention ? 'font-medium text-amber-700 dark:text-amber-400' : undefined}>
            {status.label}
          </span>
        </div>
        <Button
          onClick={connected ? onManage : onConnect}
          variant={connected && !attention ? 'outline' : 'default'}
        >
          {connected ? 'Manage' : 'Connect'}
        </Button>
      </div>

      {connected && status.lastSynced !== null && (
        <p className="text-xs text-muted-foreground" title={status.lastSynced.toLocaleString()}>
          {describeLastSynced(status.lastSynced)}
        </p>
      )}
      {connected && status.health !== 'reconnect' && status.lastSynced === null && cardStatusSyncs(type) && (
        <p className="text-xs text-muted-foreground">Never synced</p>
      )}
      {attention && status.error && (
        <p className="text-xs text-amber-700 dark:text-amber-400 break-words" role="alert">
          {status.error}
        </p>
      )}
    </div>
  );
}

function cardStatusSyncs(type: string): boolean {
  return ['google', 'outlook', 'ical', 'icloud'].includes(type);
}
