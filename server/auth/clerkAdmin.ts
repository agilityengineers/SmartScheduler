/**
 * Server-side calls to the Clerk Backend API (needs CLERK_SECRET_KEY).
 *
 * Kept in one place so every write to Clerk is easy to find and audit. Each
 * function throws ClerkAdminError with a message safe to show an admin when
 * Clerk refuses or can't be reached; callers must not half-apply a change.
 */
import { clerkClient } from '@clerk/express';
import { SUPER_ADMIN_ROLE } from './roles';

export class ClerkAdminError extends Error {
  constructor(message: string, public cause?: unknown) {
    super(message);
    this.name = 'ClerkAdminError';
  }
}

function describe(error: unknown): string {
  const e = error as any;
  return e?.errors?.[0]?.longMessage || e?.errors?.[0]?.message || e?.message || 'unknown error';
}

/**
 * Grant or remove super-admin. Stored in publicMetadata.role, which only our
 * server can write and which reaches the API in the session token's `metadata`
 * claim. Other publicMetadata keys are preserved (Clerk merges metadata).
 */
export async function setSuperAdmin(clerkUserId: string, superAdmin: boolean): Promise<void> {
  try {
    await clerkClient.users.updateUserMetadata(clerkUserId, {
      publicMetadata: { role: superAdmin ? SUPER_ADMIN_ROLE : null },
    });
  } catch (error) {
    throw new ClerkAdminError(`Could not update the super-admin role in Clerk: ${describe(error)}`, error);
  }
}

/** Delete the Clerk user. Our row is then soft-deleted by the user.deleted webhook (and by the caller, immediately). */
export async function deleteClerkUser(clerkUserId: string): Promise<void> {
  try {
    await clerkClient.users.deleteUser(clerkUserId);
  } catch (error) {
    if ((error as any)?.status === 404) return; // already gone
    throw new ClerkAdminError(`Could not delete the user in Clerk: ${describe(error)}`, error);
  }
}

/**
 * Email someone a Clerk invitation to create their account. When they sign
 * up with that address it is verified, so they link to any row an admin
 * pre-created for them (same company, team and role).
 */
export async function inviteToSignUp(email: string, redirectUrl: string): Promise<void> {
  try {
    await clerkClient.invitations.createInvitation({ emailAddress: email, redirectUrl, ignoreExisting: true, notify: true });
  } catch (error) {
    throw new ClerkAdminError(`Could not send the Clerk invitation: ${describe(error)}`, error);
  }
}

/** A single-use sign-in link for an existing Clerk user (replaces our auto-login tokens). */
export async function createSignInTicket(clerkUserId: string, expiresInSeconds: number): Promise<string> {
  try {
    const token = await clerkClient.signInTokens.createSignInToken({ userId: clerkUserId, expiresInSeconds });
    return token.token;
  } catch (error) {
    throw new ClerkAdminError(`Could not create a Clerk sign-in token: ${describe(error)}`, error);
  }
}
