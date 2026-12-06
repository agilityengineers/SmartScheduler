import type { CalendarIntegration } from '@shared/schema';

/**
 * What GET /api/integrations returns: the stored integration (without tokens)
 * plus the sync health the server derives for it.
 */
export type IntegrationView = Omit<CalendarIntegration, 'lastSynced' | 'lastSyncAttemptAt' | 'expiresAt'> & {
  lastSynced: string | Date | null;
  lastSyncAttemptAt?: string | Date | null;
  expiresAt?: string | Date | null;
  syncStatus?: 'ok' | 'error' | 'reauth_required' | null;
  syncError?: string | null;
  needsReconnect?: boolean;
};

export type IntegrationHealth = 'healthy' | 'failing' | 'reconnect' | 'disconnected';

// Providers that are synced into the calendar (Zoom, Zapier and the rest have
// nothing to sync).
const SYNCED_TYPES = ['google', 'outlook', 'ical', 'icloud'];

export function isSyncedType(type: string): boolean {
  return SYNCED_TYPES.includes(type);
}

/**
 * Health of one integration. "Connected" alone is not health: a calendar can
 * hold valid-looking credentials and still not have synced for months.
 */
export function integrationHealth(integration: IntegrationView): IntegrationHealth {
  if (integration.needsReconnect || integration.syncStatus === 'reauth_required') return 'reconnect';
  if (!integration.isConnected) return 'disconnected';
  if (integration.syncStatus === 'error') return 'failing';
  return 'healthy';
}

/** Integrations of a type the user still has (connected, or waiting to be reconnected). */
export function activeIntegrations(all: IntegrationView[] | undefined, type: string): IntegrationView[] {
  if (!Array.isArray(all)) return [];
  return all.filter(i => i.type === type && integrationHealth(i) !== 'disconnected');
}

export interface CardStatus {
  /** Worst health across the user's integrations of this type; null when there are none. */
  health: IntegrationHealth | null;
  label: string;
  /** Most recent successful sync across them, if the provider syncs at all. */
  lastSynced: Date | null;
  /** The error to show, from the least healthy integration. */
  error: string | null;
  count: number;
}

const SEVERITY: Record<IntegrationHealth, number> = { healthy: 0, disconnected: 0, failing: 1, reconnect: 2 };

/** One-line status for a provider card on the Integrations page. */
export function cardStatus(all: IntegrationView[] | undefined, type: string): CardStatus {
  const mine = activeIntegrations(all, type);
  if (mine.length === 0) {
    return { health: null, label: 'Not connected', lastSynced: null, error: null, count: 0 };
  }

  const worst = mine.reduce((a, b) => (SEVERITY[integrationHealth(b)] > SEVERITY[integrationHealth(a)] ? b : a));
  const health = integrationHealth(worst);

  const syncedAt = mine
    .map(i => (i.lastSynced ? new Date(i.lastSynced) : null))
    .filter((d): d is Date => !!d && !isNaN(d.getTime()));
  const lastSynced = syncedAt.length > 0
    ? new Date(Math.max(...syncedAt.map(d => d.getTime())))
    : null;

  const label =
    health === 'reconnect' ? 'Reconnect needed'
    : health === 'failing' ? 'Sync failing'
    : 'Connected';

  return {
    health,
    label,
    lastSynced: isSyncedType(type) ? lastSynced : null,
    error: health === 'healthy' ? null : worst.syncError || worst.error || null,
    count: mine.length,
  };
}

/** "Last synced 5 minutes ago" / "Never synced", for cards and the manage view. */
export function describeLastSynced(lastSynced: Date | string | null | undefined, now: Date = new Date()): string {
  if (!lastSynced) return 'Never synced';
  const then = new Date(lastSynced);
  if (isNaN(then.getTime())) return 'Never synced';

  const minutes = Math.round((now.getTime() - then.getTime()) / 60000);
  if (minutes < 1) return 'Last synced just now';
  if (minutes < 60) return `Last synced ${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `Last synced ${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days < 60) return `Last synced ${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.round(days / 30);
  return `Last synced ${months} months ago`;
}
