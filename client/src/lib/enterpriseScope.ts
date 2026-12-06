/**
 * Which organization the Admin > Enterprise screen is managing.
 *
 * Enterprise settings (domain control, custom booking domains, data
 * retention, SCIM) belong to an organization. A platform administrator is
 * often a member of none, so the screen cannot assume "mine": it works out a
 * sensible default and otherwise asks.
 */
interface HasId {
  id: number;
}

/**
 * The organization to manage: the one picked, else the admin's own, else the
 * only one there is. `null` means the admin has to choose.
 */
export function chooseOrganization(
  ownOrganizationId: number | null | undefined,
  organizations: HasId[],
  picked: number | null
): number | null {
  const exists = (id: number | null | undefined): id is number =>
    typeof id === 'number' && organizations.some(o => o.id === id);

  if (exists(picked)) return picked;
  if (exists(ownOrganizationId)) return ownOrganizationId;
  if (organizations.length === 1) return organizations[0].id;
  return null;
}

/** Adds `organizationId` to an API path. */
export function withOrganization(path: string, organizationId: number): string {
  return `${path}${path.includes('?') ? '&' : '?'}organizationId=${organizationId}`;
}
