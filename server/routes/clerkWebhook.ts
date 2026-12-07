/**
 * POST /api/webhooks/clerk: keeps our users table in step with Clerk.
 *
 * Configure in the Clerk dashboard (Webhooks → Add endpoint) with this URL and
 * these events: user.created, user.updated, user.deleted, organization.*,
 * organizationMembership.*. Put the endpoint's signing secret in
 * CLERK_WEBHOOK_SIGNING_SECRET.
 *
 * Signatures (Svix) are verified over the exact raw bytes: server/index.ts
 * keeps req.rawBody for /api/webhooks/*. We don't use @clerk/express's
 * verifyWebhook because it re-serialises the already-parsed JSON body, which
 * can differ from what was signed.
 *
 * Every handler is idempotent (Clerk retries, and the first sign-in may already
 * have linked the user), so a re-delivered event is harmless. Answers 2xx once
 * handled or deliberately ignored, 400 for a bad signature, 500 to ask Clerk to
 * retry.
 *
 * Organization and membership events are acknowledged and logged only until
 * Phase 2 (Clerk Organizations) is approved.
 */
import { Router, type Request, type Response } from 'express';
import { verifyWebhook } from '@clerk/backend/webhooks';
import {
  deactivateDeletedClerkUser,
  identityFromWebhookUser,
  linkOrProvisionUser,
  syncProfileFromClerk,
} from '../auth/clerkUserSync';

const router = Router();

/** Recently handled svix-ids, to skip immediate re-deliveries cheaply. Not durable; handlers are idempotent anyway. */
const recentlyHandled = new Map<string, number>();
const RECENT_TTL_MS = 10 * 60 * 1000;

function remember(id: string) {
  const now = Date.now();
  recentlyHandled.set(id, now);
  if (recentlyHandled.size > 1000) {
    recentlyHandled.forEach((at, key) => {
      if (now - at > RECENT_TTL_MS) recentlyHandled.delete(key);
    });
  }
}

/** Build the web Request that Clerk's verifier expects, from the raw bytes. */
export function toWebRequest(req: Request): globalThis.Request {
  const headers = new Headers();
  for (const name of ['svix-id', 'svix-timestamp', 'svix-signature', 'content-type']) {
    const value = req.headers[name];
    if (typeof value === 'string') headers.set(name, value);
  }
  const body = typeof (req as any).rawBody === 'string' ? (req as any).rawBody : '';
  return new Request('https://webhook.local/api/webhooks/clerk', { method: 'POST', headers, body });
}

export async function handleClerkEvent(evt: { type: string; data: any }): Promise<string> {
  switch (evt.type) {
    case 'user.created':
    case 'user.updated': {
      const identity = identityFromWebhookUser(evt.data);
      const outcome = await linkOrProvisionUser(identity);
      if (outcome.status === 'conflict') {
        // Not retryable: needs a person to look at it.
        console.error(`[clerk-webhook] ${evt.type} ${identity.clerkUserId}: ${outcome.reason}`);
        return `conflict: ${outcome.reason}`;
      }
      // Demote a super-admin mirror only on an update to an account that was
      // already linked. On first link, linkOrProvisionUser may just have
      // carried a pre-Clerk super-admin into Clerk, and this event still holds
      // the metadata from before that.
      await syncProfileFromClerk(outcome.user, identity, {
        mirrorSuperAdmin: evt.type === 'user.updated' && outcome.via === 'clerk_id',
      });
      return `${outcome.via} users.id ${outcome.user.id}`;
    }
    case 'user.deleted': {
      const clerkUserId = evt.data?.id;
      if (!clerkUserId) return 'ignored: no id';
      const result = await deactivateDeletedClerkUser(clerkUserId);
      return result ? `deactivated users.id ${result.userId}` : 'ignored: unknown user';
    }
    default:
      if (evt.type.startsWith('organization')) {
        // Phase 2. Logged so the org/membership history is visible before then.
        console.log(`[clerk-webhook] ${evt.type} ${evt.data?.id ?? ''} acknowledged (Organizations are Phase 2)`);
        return 'acknowledged (phase 2)';
      }
      return 'ignored';
  }
}

router.post('/', async (req: Request, res: Response) => {
  const signingSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
  if (!signingSecret) {
    console.error('[clerk-webhook] CLERK_WEBHOOK_SIGNING_SECRET is not set; refusing event');
    return res.status(503).json({ message: 'Webhook signing secret not configured' });
  }

  let evt;
  try {
    evt = await verifyWebhook(toWebRequest(req), { signingSecret });
  } catch (error) {
    console.warn('[clerk-webhook] signature verification failed:', (error as Error).message);
    return res.status(400).json({ message: 'Invalid signature' });
  }

  const svixId = String(req.headers['svix-id'] || '');
  if (svixId && recentlyHandled.has(svixId)) {
    return res.status(200).json({ received: true, duplicate: true });
  }

  try {
    const result = await handleClerkEvent(evt as { type: string; data: any });
    if (svixId) remember(svixId);
    console.log(`[clerk-webhook] ${evt.type} → ${result}`);
    res.status(200).json({ received: true });
  } catch (error) {
    console.error(`[clerk-webhook] ${evt.type} failed (Clerk will retry):`, error);
    res.status(500).json({ message: 'Webhook handling failed' });
  }
});

export default router;

