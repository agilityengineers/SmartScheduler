import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { storage } from '../storage';
import { UserRole, type User } from '@shared/schema';

/**
 * Whether an account may sign in, and the seed accounts that must not.
 *
 * "Disabled" is a flag on the user (users.disabled_at). A disabled account
 * cannot log in with its password, an existing session stops working on its
 * next request, and its auto-login links are revoked. Nothing it owns is
 * deleted, so an admin can re-enable it.
 *
 * Seed accounts are the demo logins (admin / companyadmin / teammanager /
 * testuser at example.com) that early versions created on first boot with
 * passwords that are written in this repository. They do not belong in a live
 * system: lockDownSeedAccounts() disables them when the server starts in
 * production.
 */

/** Passwords the seed accounts have been created with at one time or another. */
export const KNOWN_DEFAULT_PASSWORDS = [
  'adminpass', 'companypass', 'companyadminpass', 'teampass', 'teammanagerpass', 'password',
];

/** Domains reserved for documentation (RFC 2606): no real person has one. */
const RESERVED_EMAIL_DOMAINS = ['example.com', 'example.org', 'example.net'];

export function isAccountDisabled(user: Pick<User, 'disabledAt'> | null | undefined): boolean {
  return !!user?.disabledAt;
}

export const ACCOUNT_DISABLED_MESSAGE = 'This account has been disabled. Contact your administrator.';

export function isSeedAccount(user: Pick<User, 'email'>): boolean {
  const domain = (user.email || '').toLowerCase().split('@')[1] || '';
  return RESERVED_EMAIL_DOMAINS.includes(domain);
}

export async function hasDefaultPassword(user: Pick<User, 'password'>): Promise<boolean> {
  for (const candidate of KNOWN_DEFAULT_PASSWORDS) {
    try {
      if (await bcrypt.compare(candidate, user.password)) return true;
    } catch {
      // not a bcrypt hash: cannot be one of ours
      return false;
    }
  }
  return false;
}

/** A password hash nobody knows the plaintext of. */
async function unusablePasswordHash(): Promise<string> {
  return bcrypt.hash(crypto.randomBytes(48).toString('hex'), 12);
}

export async function disableAccount(
  userId: number,
  reason: string,
  options: { scramblePassword?: boolean } = {}
): Promise<User | undefined> {
  const update: Partial<User> = { disabledAt: new Date(), disabledReason: reason };
  if (options.scramblePassword) update.password = await unusablePasswordHash();
  const user = await storage.updateUser(userId, update);

  // Links that sign straight in as this account stop working with it.
  for (const token of await storage.getAutoLoginTokensByUserId(userId)) {
    if (token.revokedAt === null) {
      await storage.updateAutoLoginToken(token.id, { revokedAt: new Date() });
    }
  }
  return user;
}

export async function enableAccount(userId: number): Promise<User | undefined> {
  return storage.updateUser(userId, { disabledAt: null, disabledReason: null });
}

export interface SeedAccountReport {
  id: number;
  username: string;
  email: string;
  role: string;
  disabled: boolean;
  /** null when not checked (already disabled). */
  defaultPassword: boolean | null;
}

/** Read-only: the seed accounts present, and whether each still has a published password. */
export async function auditSeedAccounts(): Promise<SeedAccountReport[]> {
  const report: SeedAccountReport[] = [];
  for (const user of await storage.getAllUsers()) {
    if (!isSeedAccount(user)) continue;
    report.push({
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      disabled: isAccountDisabled(user),
      defaultPassword: await hasDefaultPassword(user),
    });
  }
  return report.sort((a, b) => a.id - b.id);
}

export interface LockDownResult {
  disabled: SeedAccountReport[];
  /** Why nothing was done, when nothing was. */
  skipped?: string;
}

/**
 * Disables every seed account that can still sign in. One whose password is
 * still a published default also has it replaced, so re-enabling the account
 * later cannot reopen that door.
 *
 * Refuses to act unless a real administrator exists who is not a seed account
 * and is not disabled - the platform must never be left without an admin.
 */
export async function lockDownSeedAccounts(): Promise<LockDownResult> {
  const users = await storage.getAllUsers();
  const seeds = users.filter(user => isSeedAccount(user) && !isAccountDisabled(user));
  if (seeds.length === 0) return { disabled: [] };

  const realAdmin = users.some(user =>
    user.role === UserRole.ADMIN && !isSeedAccount(user) && !isAccountDisabled(user));
  if (!realAdmin) {
    return { disabled: [], skipped: 'no other active administrator exists; create one first' };
  }

  const disabled: SeedAccountReport[] = [];
  for (const user of seeds) {
    const defaultPassword = await hasDefaultPassword(user);
    await disableAccount(user.id, 'Seed/demo account disabled automatically', { scramblePassword: defaultPassword });
    disabled.push({
      id: user.id, username: user.username, email: user.email, role: user.role,
      disabled: true, defaultPassword,
    });
  }
  return { disabled };
}

/** Whether to lock seed accounts down at boot: production, unless explicitly kept. */
export function shouldLockDownSeedAccounts(): boolean {
  if ((process.env.KEEP_SEED_ACCOUNTS || '').toLowerCase() === 'true') return false;
  return process.env.NODE_ENV === 'production';
}

/** Boot-time entry point. Never throws: a failure here must not stop the server. */
export async function enforceSeedAccountPolicy(): Promise<void> {
  if (!shouldLockDownSeedAccounts()) return;
  try {
    const result = await lockDownSeedAccounts();
    if (result.skipped) {
      console.warn(`⚠️ Seed accounts are still enabled: ${result.skipped}`);
    }
    for (const account of result.disabled) {
      console.warn(
        `🔒 Disabled seed account ${account.id} (${account.username}, ${account.role})` +
        (account.defaultPassword ? ' - it still had a DEFAULT PASSWORD, which has been replaced' : '')
      );
    }
  } catch (err) {
    console.error('❌ Could not apply the seed account policy:', err);
  }
}
