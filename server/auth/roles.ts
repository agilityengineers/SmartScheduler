/** The value of Clerk publicMetadata.role that marks a super-admin. Only our server can write publicMetadata. */
export const SUPER_ADMIN_ROLE = 'super_admin';

export function isSuperAdmin(publicMetadata: Record<string, unknown> | null | undefined): boolean {
  return publicMetadata?.role === SUPER_ADMIN_ROLE;
}
