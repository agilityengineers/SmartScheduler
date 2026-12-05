import { Router, Request, Response } from 'express';
import { z } from 'zod';
import type { CalendarIntegration } from '@shared/schema';
import { storage } from '../storage';
import { GoogleCalendarService } from '../calendarServices/googleCalendar';
import { OutlookCalendarService } from '../calendarServices/outlookCalendar';
import { calendarSyncService } from '../utils/calendarSyncService';
import {
  ReconnectRequiredError,
  describeProviderError,
  getCalendarSelection,
  type ProviderCalendar,
} from '../utils/integrationTokens';

/**
 * What the Manage dialog on the Integrations page talks to: the calendars
 * inside one connected account, which of them block availability, which one
 * bookings are written to, and an on-demand sync / connection test.
 *
 * Mounted at /api/integrations behind authMiddleware. Every route is scoped to
 * an integration the caller owns; someone else's id reads as not found.
 */
const router = Router();

async function ownedIntegration(req: Request, res: Response): Promise<CalendarIntegration | null> {
  const id = parseInt(req.params.id, 10);
  const integration = Number.isNaN(id) ? undefined : await storage.getCalendarIntegration(id);
  if (!integration || integration.userId !== req.userId) {
    res.status(404).json({ message: 'Integration not found' });
    return null;
  }
  return integration;
}

function listCalendars(integration: CalendarIntegration): Promise<ProviderCalendar[]> {
  if (integration.type === 'google') {
    return new GoogleCalendarService(integration.userId).listCalendars(integration.id);
  }
  return new OutlookCalendarService(integration.userId).listCalendars(integration.id);
}

function supportsCalendarPicker(integration: CalendarIntegration): boolean {
  return integration.type === 'google' || integration.type === 'outlook';
}

/** Answers a provider failure in a shape the dialog can turn into "Reconnect". */
function sendProviderError(res: Response, error: unknown): void {
  const reconnectRequired = error instanceof ReconnectRequiredError;
  res.status(reconnectRequired ? 409 : 502).json({
    message: describeProviderError(error),
    reconnectRequired,
  });
}

/** GET /:id/calendars — the account's calendars plus the current selection. */
router.get('/:id(\\d+)/calendars', async (req: Request, res: Response) => {
  try {
    const integration = await ownedIntegration(req, res);
    if (!integration) return;

    if (!supportsCalendarPicker(integration)) {
      return res.status(400).json({ message: 'This integration has no calendars to choose from' });
    }
    if (!integration.isConnected) {
      return res.status(409).json({
        message: integration.error || 'This calendar is not connected',
        reconnectRequired: true,
      });
    }

    const calendars = await listCalendars(integration);
    const available = new Set(calendars.map(calendar => calendar.id));
    const selection = getCalendarSelection(integration);

    // The stored default may be the literal 'primary' on older rows; resolve it
    // to the real calendar so the picker has something to tick.
    const primaryId = calendars.find(calendar => calendar.primary)?.id;
    const resolve = (id: string) => (available.has(id) ? id : primaryId);

    const conflictCalendarIds = Array.from(new Set(
      selection.conflictCalendarIds.map(resolve).filter((id): id is string => !!id)
    ));

    res.json({
      accountEmail: (integration.metadata as any)?.accountEmail || null,
      calendars,
      conflictCalendarIds,
      writeCalendarId: resolve(selection.writeCalendarId) || null,
    });
  } catch (error) {
    sendProviderError(res, error);
  }
});

/** PUT /:id/calendars — save which calendars are read for conflicts and written to. */
router.put('/:id(\\d+)/calendars', async (req: Request, res: Response) => {
  try {
    const integration = await ownedIntegration(req, res);
    if (!integration) return;

    if (!supportsCalendarPicker(integration)) {
      return res.status(400).json({ message: 'This integration has no calendars to choose from' });
    }
    if (!integration.isConnected) {
      return res.status(409).json({
        message: integration.error || 'This calendar is not connected',
        reconnectRequired: true,
      });
    }

    const body = z.object({
      conflictCalendarIds: z.array(z.string().min(1)).min(1, 'Choose at least one calendar to check for conflicts').max(50),
      writeCalendarId: z.string().min(1),
    }).safeParse(req.body);
    if (!body.success) {
      return res.status(400).json({ message: body.error.issues[0]?.message || 'Invalid calendar selection' });
    }

    // Only ids that really exist in this account, and only a writable target.
    const calendars = await listCalendars(integration);
    const byId = new Map(calendars.map(calendar => [calendar.id, calendar]));

    const unknown = body.data.conflictCalendarIds.find(id => !byId.has(id));
    if (unknown) {
      return res.status(400).json({ message: 'One of the selected calendars is not in this account' });
    }
    const writeTarget = byId.get(body.data.writeCalendarId);
    if (!writeTarget) {
      return res.status(400).json({ message: 'The calendar chosen for bookings is not in this account' });
    }
    if (!writeTarget.canWrite) {
      return res.status(400).json({ message: `"${writeTarget.name}" is read-only, so bookings cannot be added to it` });
    }

    await storage.updateCalendarIntegration(integration.id, {
      settings: {
        ...((integration.settings as Record<string, unknown> | null) || {}),
        conflictCalendarIds: Array.from(new Set(body.data.conflictCalendarIds)),
        writeCalendarId: body.data.writeCalendarId,
      },
    });

    // Re-read with the new selection straight away: newly ticked calendars
    // start blocking slots, unticked ones stop.
    const sync = await calendarSyncService.syncIntegrationDetailed(req.userId, integration.id, integration.type);

    res.json({ message: 'Calendar selection saved', sync });
  } catch (error) {
    sendProviderError(res, error);
  }
});

/**
 * POST /:id/sync — sync one calendar now (for Zoom: test the connection).
 * Answers 409 with reconnectRequired when the grant is dead.
 */
router.post('/:id(\\d+)/sync', async (req: Request, res: Response) => {
  try {
    const integration = await ownedIntegration(req, res);
    if (!integration) return;

    const outcome = await calendarSyncService.syncIntegrationDetailed(
      req.userId, integration.id, integration.type
    );

    if (!outcome.ok) {
      return res.status(outcome.reconnectRequired ? 409 : 502).json({
        message: outcome.error || 'Sync failed',
        reconnectRequired: !!outcome.reconnectRequired,
      });
    }

    const updated = await storage.getCalendarIntegration(integration.id);
    res.json({
      message: integration.type === 'zoom' ? 'Zoom connection is working' : 'Calendar synced',
      result: outcome.result || null,
      lastSynced: updated?.lastSynced || null,
    });
  } catch (error) {
    sendProviderError(res, error);
  }
});

export default router;
