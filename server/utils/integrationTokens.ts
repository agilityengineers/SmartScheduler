import type { CalendarIntegration } from '@shared/schema';
import { storage } from '../storage';
import {
  refreshGoogleAccessToken,
  refreshOutlookAccessToken,
  refreshZoomAccessToken,
} from './oauthUtils';
import { notifyCalendarDisconnected } from './calendarDisconnectNotifier';

/**
 * Token lifecycle for OAuth integrations (Google, Outlook, Zoom).
 *
 * Every provider service used to carry its own copy of "refresh if expired",
 * and each copy handled failure differently: some threw a generic error, some
 * flipped is_connected without saying why, and none recorded anything a user
 * could see. Worse, the copies were only reached for the integration the
 * service happened to pick (the primary), so a perfectly refreshable token on a
 * non-primary row was never refreshed at all and its sync silently did nothing.
 *
 * This module is the one place that:
 *   - refreshes the access token of the SPECIFIC row it is handed and saves the
 *     new expiry,
 *   - turns a dead grant (invalid_grant) into is_connected=false +
 *     status='reconnect_required' + a readable error, so the UI can say
 *     "Reconnect" instead of "Connected",
 *   - leaves the row connected on a transient failure (network, 5xx), and
 *   - stamps last_synced only when a sync really fetched from the provider.
 */

export const IntegrationStatus = {
  ACTIVE: 'active',
  RECONNECT_REQUIRED: 'reconnect_required',
  ERROR: 'error',
  DISCONNECTED: 'disconnected',
} as const;

/** The provider no longer honours our grant; only the user can fix it. */
export class ReconnectRequiredError extends Error {
  readonly reconnectRequired = true;
  constructor(public readonly integrationId: number, message: string) {
    super(message);
    this.name = 'ReconnectRequiredError';
  }
}

export interface RefreshedTokens {
  access_token?: string | null;
  refresh_token?: string | null;
  expiry_date?: number | null;
}

type Refresher = (refreshToken: string) => Promise<RefreshedTokens>;

const refreshers: Record<string, Refresher> = {
  google: (token) => refreshGoogleAccessToken(token),
  outlook: (token) => refreshOutlookAccessToken(token),
  zoom: (token) => refreshZoomAccessToken(token),
};

/** Test seam: swap a provider's refresh call. Returns a function that restores it. */
export function setTokenRefresherForTests(type: string, refresher: Refresher): () => void {
  const previous = refreshers[type];
  refreshers[type] = refresher;
  return () => { refreshers[type] = previous; };
}

export function isOAuthIntegrationType(type: string): boolean {
  return type in refreshers;
}

// Refresh a little early so a token cannot expire between this check and the
// provider call it is about to authorise.
const EXPIRY_SKEW_MS = 2 * 60 * 1000;

// OAuth error codes that mean the grant itself is gone (revoked, expired,
// password changed, consent withdrawn). Retrying cannot help.
const DEAD_GRANT_CODES = new Set(['invalid_grant', 'interaction_required', 'consent_required']);

function providerErrorCode(err: any): string | undefined {
  const data = err?.response?.data;
  if (data && typeof data === 'object' && typeof data.error === 'string') return data.error;
  if (typeof err?.code === 'string') return err.code;
  return undefined;
}

export function isDeadGrantError(err: any): boolean {
  const code = providerErrorCode(err);
  if (code && DEAD_GRANT_CODES.has(code)) return true;
  return typeof err?.message === 'string' && /\binvalid_grant\b/.test(err.message);
}

/** True for a provider API response that rejected the access token itself. */
export function isUnauthorizedApiError(err: any): boolean {
  const status = err?.response?.status ?? err?.statusCode ?? err?.status ?? err?.code;
  return status === 401 || status === '401';
}

export function describeProviderError(err: any): string {
  const data = err?.response?.data;
  const code = providerErrorCode(err);
  const detail =
    (data && typeof data === 'object' && (data.error_description || data.reason || data.error?.message)) ||
    err?.message ||
    String(err);
  const text = code && !String(detail).includes(code) ? `${code}: ${detail}` : String(detail);
  // Microsoft appends trace ids and timestamps over several lines; keep line one.
  return text.split('\n')[0].slice(0, 300);
}

function providerLabel(type: string): string {
  switch (type) {
    case 'google': return 'Google';
    case 'outlook': return 'Microsoft';
    case 'zoom': return 'Zoom';
    default: return type.charAt(0).toUpperCase() + type.slice(1);
  }
}

/**
 * Makes sure a user's primary integration of a type is one that works.
 *
 * "Primary" is what the rest of the app falls back to when it is not told which
 * calendar to use. Left on a disconnected row it sent every such caller to a
 * dead token while a healthy connection sat next to it unused.
 */
export async function ensurePrimaryIsConnected(userId: number, type: string): Promise<void> {
  const ofType = (await storage.getCalendarIntegrations(userId)).filter(i => i.type === type);
  const connected = ofType.filter(i => i.isConnected);
  if (connected.length === 0) return; // nothing better to move it to

  const primaries = ofType.filter(i => i.isPrimary);
  const keep = primaries.find(i => i.isConnected) || connected[0];

  for (const row of primaries) {
    if (row.id !== keep.id) {
      await storage.updateCalendarIntegration(row.id, { isPrimary: false });
    }
  }
  if (!keep.isPrimary) {
    await storage.updateCalendarIntegration(keep.id, { isPrimary: true });
  }

  // Keep the user's "write bookings here" default off a dead or missing row.
  if (type === 'zoom') return;
  const settings = await storage.getSettings(userId);
  if (!settings) return;
  const all = await storage.getCalendarIntegrations(userId);
  const current = settings.defaultCalendarIntegrationId
    ? all.find(i => i.id === settings.defaultCalendarIntegrationId)
    : undefined;
  if (!current || (!current.isConnected && current.type === type)) {
    await storage.updateSettings(userId, {
      defaultCalendar: type,
      defaultCalendarIntegrationId: keep.id,
    });
  }
}

/**
 * Records that the provider has stopped honouring this connection, and tells
 * the owner. Only the connected -> disconnected transition notifies, so a user
 * is not emailed again for a row that is already waiting on them.
 */
export async function markNeedsReconnect(integration: CalendarIntegration, reason: string): Promise<void> {
  const wasConnected = integration.isConnected !== false;

  await storage.updateCalendarIntegration(integration.id, {
    isConnected: false,
    status: IntegrationStatus.RECONNECT_REQUIRED,
    error: reason,
  });

  console.warn(
    `[integrationTokens] Integration ${integration.id} (${integration.type}, user ${integration.userId}) ` +
    `needs to be reconnected: ${reason}`
  );

  try {
    await ensurePrimaryIsConnected(integration.userId, integration.type);
  } catch (err) {
    console.error('[integrationTokens] Could not move the primary flag:', err);
  }

  if (wasConnected) {
    await notifyCalendarDisconnected(integration, reason);
  }
}

// One refresh per integration at a time within this process. Zoom and Microsoft
// rotate the refresh token on every use, so two overlapping refreshes with the
// same token would leave the second holding an invalidated one.
const inflight = new Map<number, Promise<CalendarIntegration>>();

async function refresh(integration: CalendarIntegration): Promise<CalendarIntegration> {
  const refresher = refreshers[integration.type];
  if (!refresher) return integration;

  const label = providerLabel(integration.type);

  if (!integration.refreshToken) {
    const reason = `${label} did not give us a refresh token for this connection. Reconnect to restore access.`;
    await markNeedsReconnect(integration, reason);
    throw new ReconnectRequiredError(integration.id, reason);
  }

  try {
    const tokens = await refresher(integration.refreshToken);
    if (!tokens.access_token) {
      throw new Error(`${label} returned no access token`);
    }

    const fields = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token || integration.refreshToken,
      expiresAt: new Date(tokens.expiry_date || Date.now() + 3600 * 1000),
      status: IntegrationStatus.ACTIVE,
      error: null,
    };
    const updated = await storage.updateCalendarIntegration(integration.id, fields);
    console.log(
      `[integrationTokens] Refreshed ${integration.type} token for integration ${integration.id}; ` +
      `valid until ${fields.expiresAt.toISOString()}`
    );
    return updated ?? { ...integration, ...fields };
  } catch (err) {
    if (isDeadGrantError(err)) {
      // Another instance may have refreshed (and rotated the token) between our
      // read and this call. If the stored row now carries a different, live
      // token, use that instead of declaring the connection dead.
      const latest = await storage.getCalendarIntegration(integration.id);
      if (
        latest && latest.isConnected && latest.accessToken &&
        latest.refreshToken && latest.refreshToken !== integration.refreshToken &&
        latest.expiresAt && new Date(latest.expiresAt).getTime() > Date.now()
      ) {
        return latest;
      }

      const reason =
        `${label} rejected the saved authorization (${describeProviderError(err)}). ` +
        `Access was revoked or has expired - reconnect to restore it.`;
      await markNeedsReconnect(latest ?? integration, reason);
      throw new ReconnectRequiredError(integration.id, reason);
    }

    // Anything else (network, 5xx, misconfigured client secret) is not the
    // user's to fix by reconnecting, so the row stays connected and the next
    // attempt tries again. Surface it so it is not silent.
    const message = `Could not refresh the ${label} token: ${describeProviderError(err)}`;
    await storage.updateCalendarIntegration(integration.id, {
      status: IntegrationStatus.ERROR,
      error: message,
    });
    throw new Error(message);
  }
}

/**
 * Returns the integration with an access token that is good to use now,
 * refreshing and saving it first when it has expired (or when `force` is set,
 * for a token the provider has just rejected).
 *
 * Throws ReconnectRequiredError when the grant is dead; the row has already
 * been marked by the time it throws.
 */
export async function ensureFreshAccessToken(
  integration: CalendarIntegration,
  options: { force?: boolean } = {}
): Promise<CalendarIntegration> {
  if (!isOAuthIntegrationType(integration.type)) return integration;

  const expired =
    !!integration.expiresAt &&
    new Date(integration.expiresAt).getTime() - EXPIRY_SKEW_MS <= Date.now();

  if (!options.force && integration.accessToken && !expired) {
    return integration;
  }

  const running = inflight.get(integration.id);
  if (running) return running;

  const attempt = refresh(integration).finally(() => inflight.delete(integration.id));
  inflight.set(integration.id, attempt);
  return attempt;
}

/**
 * Runs a provider API call with a valid token. If the provider rejects a token
 * we believed was valid (revoked out from under us), refreshes once and retries;
 * a second rejection means the grant no longer covers what we need.
 */
export async function withIntegrationAuth<T>(
  integration: CalendarIntegration,
  call: (fresh: CalendarIntegration) => Promise<T>
): Promise<T> {
  const fresh = await ensureFreshAccessToken(integration);
  try {
    return await call(fresh);
  } catch (err) {
    if (!isUnauthorizedApiError(err)) throw err;

    const retried = await ensureFreshAccessToken(fresh, { force: true });
    try {
      return await call(retried);
    } catch (retryErr) {
      if (!isUnauthorizedApiError(retryErr)) throw retryErr;
      const reason =
        `${providerLabel(integration.type)} is refusing this connection even with a new token ` +
        `(${describeProviderError(retryErr)}). Reconnect and grant the requested permissions.`;
      await markNeedsReconnect(retried, reason);
      throw new ReconnectRequiredError(integration.id, reason);
    }
  }
}

/** Call after a sync has fetched from the provider. The only writer of last_synced. */
export async function recordSyncSuccess(integrationId: number): Promise<void> {
  await storage.updateCalendarIntegration(integrationId, {
    lastSynced: new Date(),
    status: IntegrationStatus.ACTIVE,
    error: null,
  });
}

/**
 * Call when a sync failed for a reason other than a dead grant (that case has
 * already been recorded by markNeedsReconnect). last_synced is deliberately
 * left alone: it must keep pointing at the last time data really arrived.
 */
export async function recordSyncFailure(integrationId: number, err: unknown): Promise<void> {
  if (err instanceof ReconnectRequiredError) return;
  try {
    await storage.updateCalendarIntegration(integrationId, {
      status: IntegrationStatus.ERROR,
      error: `Last sync failed: ${describeProviderError(err)}`,
    });
  } catch (updateErr) {
    console.error('[integrationTokens] Could not record a sync failure:', updateErr);
  }
}

export interface CalendarSelection {
  /** Calendars whose events block the user's availability. */
  conflictCalendarIds: string[];
  /** Calendar new bookings are written to. */
  writeCalendarId: string;
}

/**
 * Which of the account's calendars this connection reads and writes. Defaults to
 * the account's own primary calendar - the behaviour before a picker existed.
 */
export function getCalendarSelection(integration: CalendarIntegration): CalendarSelection {
  const fallback = integration.calendarId || 'primary';
  const raw = (integration.settings || {}) as Partial<CalendarSelection>;

  const conflictCalendarIds = Array.isArray(raw.conflictCalendarIds)
    ? raw.conflictCalendarIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : [];

  return {
    conflictCalendarIds: conflictCalendarIds.length > 0 ? conflictCalendarIds : [fallback],
    writeCalendarId:
      typeof raw.writeCalendarId === 'string' && raw.writeCalendarId ? raw.writeCalendarId : fallback,
  };
}

/** One calendar inside a connected account, as offered by the Manage picker. */
export interface ProviderCalendar {
  id: string;
  name: string;
  /** The account's own default calendar. */
  primary: boolean;
  /** Whether bookings can be written to it. */
  canWrite: boolean;
}

export interface CalendarSyncResult {
  /** Events the provider returned for the sync window. */
  fetched: number;
  created: number;
  updated: number;
  removed: number;
}
