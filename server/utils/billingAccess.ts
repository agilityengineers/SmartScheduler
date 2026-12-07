/**
 * Who may act on which billing record.
 *
 * Every Stripe route except the webhook acts on behalf of a signed-in user, and
 * must decide whose subscription / Stripe customer it is touching. The rules:
 *
 *   - ADMIN may act on anything.
 *   - A user-level record belongs to that user only.
 *   - A team-level record needs the TEAM_MANAGER of that team, or the
 *     COMPANY_ADMIN of the organization that owns the team.
 *   - An organization-level record needs the COMPANY_ADMIN of that org.
 *
 * Targets must come from stored rows (a subscription's userId/teamId/orgId),
 * or from request ids that have been run through canManageBilling() — never
 * trusted straight from the body.
 */
import type { Request } from 'express';
import { storage } from '../storage';
import { UserRole, type Subscription } from '@shared/schema';

export type BillingTargetKind = 'user' | 'team' | 'organization';

export interface BillingTarget {
  kind: BillingTargetKind;
  id: number;
}

export interface BillingActor {
  userId: number;
  role: string;
  teamId: number | null;
  organizationId: number | null;
}

/** The signed-in caller, as authMiddleware left it on the request; null if none. */
export function actorFromRequest(req: Request): BillingActor | null {
  if (!req.userId) return null;
  return {
    userId: req.userId,
    role: req.userRole,
    teamId: req.teamId ?? null,
    organizationId: req.organizationId ?? null,
  };
}

export function isAdmin(actor: BillingActor): boolean {
  return actor.role === UserRole.ADMIN;
}

/** A positive integer id from a body field or route param, or null. */
export function parseId(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const n = parseInt(value, 10);
    return n > 0 ? n : null;
  }
  return null;
}

/**
 * Every target the request body names, most specific first (user, team, org).
 * The caller still has to authorize whichever one it picks.
 */
export function targetsFromIds(ids: { userId?: unknown; teamId?: unknown; organizationId?: unknown }): BillingTarget[] {
  const targets: BillingTarget[] = [];
  const userId = parseId(ids.userId);
  const teamId = parseId(ids.teamId);
  const organizationId = parseId(ids.organizationId);
  if (userId) targets.push({ kind: 'user', id: userId });
  if (teamId) targets.push({ kind: 'team', id: teamId });
  if (organizationId) targets.push({ kind: 'organization', id: organizationId });
  return targets;
}

/** The record a stored subscription belongs to; null if it names none. */
export function targetFromSubscription(subscription: Subscription): BillingTarget | null {
  if (subscription.userId) return { kind: 'user', id: subscription.userId };
  if (subscription.teamId) return { kind: 'team', id: subscription.teamId };
  if (subscription.organizationId) return { kind: 'organization', id: subscription.organizationId };
  return null;
}

/** Whether `actor` may read or change billing for `target`. */
export async function canManageBilling(actor: BillingActor, target: BillingTarget | null): Promise<boolean> {
  if (isAdmin(actor)) return true;
  if (!target) return false;

  switch (target.kind) {
    case 'user':
      return target.id === actor.userId;

    case 'team': {
      if (actor.role === UserRole.TEAM_MANAGER) {
        return actor.teamId === target.id;
      }
      if (actor.role === UserRole.COMPANY_ADMIN && actor.organizationId) {
        const team = await storage.getTeam(target.id);
        return !!team && team.organizationId === actor.organizationId;
      }
      return false;
    }

    case 'organization':
      return actor.role === UserRole.COMPANY_ADMIN && actor.organizationId === target.id;
  }
}

/** The Stripe customer id stored on the target's own row, or null. */
export async function getStoredCustomerId(target: BillingTarget): Promise<string | null> {
  switch (target.kind) {
    case 'user':
      return (await storage.getUser(target.id))?.stripeCustomerId ?? null;
    case 'team':
      return (await storage.getTeam(target.id))?.stripeCustomerId ?? null;
    case 'organization':
      return (await storage.getOrganization(target.id))?.stripeCustomerId ?? null;
  }
}

export async function setStoredCustomerId(target: BillingTarget, stripeCustomerId: string): Promise<void> {
  switch (target.kind) {
    case 'user':
      await storage.updateUser(target.id, { stripeCustomerId });
      return;
    case 'team':
      await storage.updateTeam(target.id, { stripeCustomerId });
      return;
    case 'organization':
      await storage.updateOrganization(target.id, { stripeCustomerId });
      return;
  }
}

/** Stripe metadata naming the target, so the webhook links the result to it. */
export function metadataForTarget(target: BillingTarget): Record<string, string> {
  const key = target.kind === 'user' ? 'userId' : target.kind === 'team' ? 'teamId' : 'organizationId';
  return { [key]: String(target.id) };
}
