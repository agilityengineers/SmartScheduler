import { storage } from '../storage';
import { emailService } from './emailService';
import type { CalendarIntegration } from '@shared/schema';

function providerName(integration: CalendarIntegration): string {
  switch (integration.type) {
    case 'google': return 'Google Calendar';
    case 'outlook': return 'Outlook Calendar';
    case 'zoom': return 'Zoom';
    default:
      return integration.type
        ? integration.type.charAt(0).toUpperCase() + integration.type.slice(1)
        : 'Calendar';
  }
}

/**
 * Emails the owner that a connection stopped working, so a revoked or expired
 * token does not leave their availability quietly stale. Never throws -
 * a notification failure must not break a sync path.
 *
 * The caller decides WHEN to notify (only on the connected -> disconnected
 * transition); this only sends.
 */
export async function notifyCalendarDisconnected(
  integration: CalendarIntegration,
  reason = 'authorization expired'
): Promise<void> {
  try {
    const user = await storage.getUser(integration.userId);
    if (!user?.email) return;

    const name = providerName(integration);
    const consequence = integration.type === 'zoom'
      ? 'new bookings will not get a Zoom link'
      : 'SmartScheduler can no longer see your busy times or add bookings to it';

    await emailService.sendEmail({
      to: user.email,
      subject: `Action needed: reconnect ${name}`,
      text:
        `Your ${name} connection stopped working, so ${consequence}.\n\n` +
        `Reason: ${reason}\n\n` +
        `Open Integrations in SmartScheduler and choose Reconnect to restore it.`,
      html:
        `<p>Your <strong>${name}</strong> connection stopped working, so ${consequence}.</p>` +
        `<p><em>${reason.replace(/</g, '&lt;')}</em></p>` +
        `<p>Open <strong>Integrations</strong> in SmartScheduler and choose ` +
        `<strong>Reconnect</strong> to restore it.</p>`,
    });
    console.log(`[calendar] Notified user ${integration.userId} that ${name} needs reconnecting`);
  } catch (err) {
    console.error('[calendar] Failed to notify user of calendar disconnect:', err);
  }
}

/**
 * Marks an integration as needing reconnection and notifies its owner.
 * Kept for existing callers; the logic lives in integrationTokens.
 */
export async function markCalendarDisconnected(
  integration: CalendarIntegration,
  reason = 'authorization expired'
): Promise<void> {
  try {
    const { markNeedsReconnect } = await import('./integrationTokens');
    await markNeedsReconnect(integration, reason);
  } catch (err) {
    console.error('[calendar] Failed to mark calendar disconnected:', err);
  }
}
