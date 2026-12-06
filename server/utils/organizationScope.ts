/**
 * Which organization an organization-settings request is about.
 *
 * Domain control, custom booking domains, data retention and SCIM are all
 * settings OF an organization. The routes used to read the organization off
 * the signed-in user and answer 400 "No organization" when there was none -
 * which is every platform administrator who is not themselves a member of an
 * organization. The Admin > Enterprise screen then showed "No domains
 * configured" over three failed requests.
 *
 * The rule now:
 *  - a company admin manages their own organization, and only that one;
 *  - a platform admin manages the organization they name (?organizationId=),
 *    or their own when they name none;
 *  - anyone left without an organization gets an answer that says so, with a
 *    `code` the screen can act on.
 */
import type { Request } from 'express';
import { storage } from '../storage';

/** The caller is a company admin who belongs to no organization. */
export const NO_ORGANIZATION = 'no_organization';
/** The caller is a platform admin and has to say which organization. */
export const ORGANIZATION_REQUIRED = 'organization_required';

export type OrganizationScope =
  | { ok: true; organizationId: number }
  | { ok: false; status: number; body: { message: string; code?: string } };

interface ScopeUser {
  role?: string | null;
  organizationId?: number | null;
}

const refuse = (status: number, message: string, code?: string): OrganizationScope => ({
  ok: false,
  status,
  body: code ? { message, code } : { message },
});

function isBlank(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** Pure decision: which organization, or why not. */
export function decideOrganizationScope(
  user: ScopeUser | null | undefined,
  requested?: unknown
): OrganizationScope {
  if (!user) return refuse(401, 'Unauthorized');
  if (user.role !== 'admin' && user.role !== 'company_admin') {
    return refuse(403, 'Insufficient permissions');
  }

  let requestedId: number | null = null;
  if (!isBlank(requested)) {
    requestedId = Number(requested);
    if (!Number.isInteger(requestedId) || requestedId <= 0) {
      return refuse(400, 'Invalid organization');
    }
  }

  if (user.role === 'company_admin') {
    if (!user.organizationId) {
      return refuse(
        400,
        'Your account does not belong to an organization yet, so there are no organization settings ' +
          'to manage. Ask a platform administrator to add you to one.',
        NO_ORGANIZATION
      );
    }
    if (requestedId !== null && requestedId !== user.organizationId) {
      return refuse(403, 'You can only manage your own organization');
    }
    return { ok: true, organizationId: user.organizationId };
  }

  const organizationId = requestedId ?? user.organizationId ?? null;
  if (!organizationId) {
    return refuse(
      400,
      'Choose an organization to manage these settings. Your administrator account is not attached to one.',
      ORGANIZATION_REQUIRED
    );
  }
  return { ok: true, organizationId };
}

/**
 * The organization this request is scoped to. `requested` defaults to
 * `?organizationId=`; pass it explicitly when the route names the
 * organization some other way (a path segment, the body).
 */
export async function organizationScopeFor(req: Request, requested?: unknown): Promise<OrganizationScope> {
  const userId = (req as any).userId ?? (req.session as any)?.userId;
  const user = userId ? await storage.getUser(userId) : undefined;
  const asked = isBlank(requested) ? req.query?.organizationId : requested;

  const scope = decideOrganizationScope(user, asked);
  if (!scope.ok) return scope;

  // A platform admin may have named any id: make sure it is a real one, so a
  // typo reads as "not found" rather than as an empty organization.
  if (scope.organizationId !== user?.organizationId) {
    const organization = await storage.getOrganization(scope.organizationId);
    if (!organization) return refuse(404, 'Organization not found');
  }
  return scope;
}
