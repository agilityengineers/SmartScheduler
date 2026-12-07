/**
 * Move existing SmartScheduler users into Clerk (Phase 1).
 *
 * For every live users row that isn't linked yet, create a Clerk user with:
 *   - external_id = users.id (how the server links the two, see clerkUserSync)
 *   - the same email (case preserved). An address we never verified goes in
 *     as "reserved": usable for sign-in, not claimable by anyone else, but
 *     not marked verified.
 *   - the bcrypt password hash, so the existing password keeps working
 *   - a username that meets Clerk's rules (ours may not; changes are reported)
 *   - publicMetadata.role = "super_admin" for platform admins
 * then write the Clerk user ID back to users.clerk_user_id.
 *
 * Nothing else moves. Bookings, event types, calendar connections, company
 * and team stay keyed to users.id, which does not change. Calendar tokens
 * are not read or touched.
 *
 * Safe to re-run: linked rows are skipped, and a Clerk user that already
 * exists for the email (for example someone who signed up meanwhile) is
 * linked instead of duplicated, as long as it isn't tied to another row.
 *
 * planMigration() is pure (no Clerk calls) and is what the dry run prints.
 */
import type { User } from '@shared/schema';
import { storage } from '../storage';
import { SUPER_ADMIN_ROLE } from './roles';

export type Outcome =
  | 'created'
  | 'linked_existing'
  | 'would_create'
  | 'skipped_already_linked'
  | 'skipped_deactivated'
  | 'failed';

export interface PlannedUser {
  userId: number;
  email: string;
  oldUsername: string;
  clerkUsername: string;
  firstName?: string;
  lastName?: string;
  emailStatus: 'verified' | 'reserved';
  passwordDigest: string | null;
  superAdmin: boolean;
  warnings: string[];
}

export interface ReportRow {
  userId: number;
  email: string;
  oldUsername: string;
  clerkUsername: string;
  outcome: Outcome;
  clerkUserId: string;
  detail: string;
}

export interface Plan {
  toMigrate: PlannedUser[];
  rows: ReportRow[]; // skips and failures found while planning
}

/** What the migration needs from Clerk; the CLI passes the real Backend API, tests a fake. */
export interface ClerkUsersPort {
  createUser(p: PlannedUser): Promise<{ id: string }>;
  findByEmail(email: string): Promise<{ id: string; externalId: string | null } | null>;
  setExternalId(clerkUserId: string, externalId: string): Promise<void>;
}

const BCRYPT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Clerk usernames: 4–64 characters, letters, digits, "_" and "-", not only
 * digits (the instance's settings). Ours may hold dots, "@" (SCIM used the
 * email) or be short, so sanitise and make unique within this run.
 */
export function toClerkUsername(username: string, userId: number, taken: Set<string>): string {
  let base = (username || '').toLowerCase().replace(/@.*$/, '').replace(/[^a-z0-9_-]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '');
  if (base.length < 4 || /^\d+$/.test(base)) base = `${base || 'user'}_${userId}`;
  base = base.slice(0, 64);
  let candidate = base;
  for (let i = 2; taken.has(candidate); i++) candidate = `${base.slice(0, 60)}_${i}`;
  taken.add(candidate);
  return candidate;
}

export function planMigration(users: User[]): Plan {
  const rows: ReportRow[] = [];
  const toMigrate: PlannedUser[] = [];
  const firstByEmail = new Map<string, number>();
  const takenUsernames = new Set<string>();

  const sorted = [...users].sort((a, b) => a.id - b.id);
  // Reserve usernames of already-linked users so new ones don't collide.
  for (const u of sorted) {
    if (u.clerkUserId) takenUsernames.add((u.username || '').toLowerCase());
  }

  for (const u of sorted) {
    const email = (u.email || '').trim();
    const base = { userId: u.id, email, oldUsername: u.username, clerkUsername: '', clerkUserId: u.clerkUserId || '' };

    if (u.clerkUserId) {
      rows.push({ ...base, outcome: 'skipped_already_linked', detail: '' });
      if (email) firstByEmail.set(email.toLowerCase(), u.id);
      continue;
    }
    if (u.deactivatedAt) {
      rows.push({ ...base, outcome: 'skipped_deactivated', detail: 'account was deleted' });
      continue;
    }
    if (!EMAIL.test(email)) {
      rows.push({ ...base, outcome: 'failed', detail: 'no valid email address on the account' });
      continue;
    }
    const lower = email.toLowerCase();
    const earlier = firstByEmail.get(lower);
    if (earlier !== undefined) {
      rows.push({
        ...base,
        outcome: 'failed',
        detail: `same email (ignoring case) as users.id ${earlier}, which is migrated instead; merge or change this account by hand`,
      });
      continue;
    }
    firstByEmail.set(lower, u.id);

    const warnings: string[] = [];
    const clerkUsername = toClerkUsername(u.username, u.id, takenUsernames);
    if (clerkUsername !== (u.username || '').toLowerCase()) {
      warnings.push(`username "${u.username}" is not valid in Clerk; signs in as "${clerkUsername}" (or by email)`);
    }

    let passwordDigest: string | null = null;
    if (u.password && BCRYPT.test(u.password)) passwordDigest = u.password;
    else if (u.password) warnings.push('stored password is not a bcrypt hash; must use email code or "Forgot password"');
    else warnings.push('no password on the account; signs in with an email code, Google, LinkedIn or Microsoft');

    if (!u.emailVerified) warnings.push('email was never verified here; imported as reserved (sign-in works, Clerk verifies on first use)');

    toMigrate.push({
      userId: u.id,
      email,
      oldUsername: u.username,
      clerkUsername,
      firstName: u.firstName || undefined,
      lastName: u.lastName || undefined,
      emailStatus: u.emailVerified ? 'verified' : 'reserved',
      passwordDigest,
      superAdmin: u.role === 'admin',
      warnings,
    });
  }
  return { toMigrate, rows };
}

function errorCode(error: unknown): string {
  const e = error as any;
  return e?.errors?.[0]?.code || e?.code || '';
}

function errorText(error: unknown): string {
  const e = error as any;
  return e?.errors?.[0]?.longMessage || e?.errors?.[0]?.message || e?.message || String(error);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retry Clerk's rate limit (429) with the delay it asks for, a few times. */
async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      const e = error as any;
      if (e?.status === 429 && attempt < 5) {
        await sleep(((e?.retryAfter as number) || 2 ** attempt) * 1000);
        continue;
      }
      throw error;
    }
  }
}

/** Migrate one planned user. Never throws: failures become report rows. */
export async function migrateOne(p: PlannedUser, clerk: ClerkUsersPort): Promise<ReportRow> {
  const row = (outcome: Outcome, clerkUserId: string, detail: string): ReportRow => ({
    userId: p.userId,
    email: p.email,
    oldUsername: p.oldUsername,
    clerkUsername: p.clerkUsername,
    outcome,
    clerkUserId,
    detail: [detail, ...p.warnings].filter(Boolean).join('; '),
  });

  // Re-check: the person may have signed in (and been linked) since planning.
  const current = await storage.getUser(p.userId);
  if (current?.clerkUserId) return row('skipped_already_linked', current.clerkUserId, '');

  let clerkUserId: string;
  let outcome: Outcome = 'created';
  try {
    clerkUserId = (await withRetry(() => clerk.createUser(p))).id;
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'form_identifier_exists') return row('failed', '', `Clerk refused the user: ${errorText(error)}`);

    // Email or username already in Clerk. If it's this person's email and the
    // Clerk user isn't tied to another row, link it.
    const existing = await withRetry(() => clerk.findByEmail(p.email)).catch(() => null);
    if (!existing) {
      return row('failed', '', `Clerk says the username or email is taken (${errorText(error)}); pick another username for this account and re-run`);
    }
    if (existing.externalId && existing.externalId !== String(p.userId)) {
      return row('failed', existing.id, `email belongs to Clerk user ${existing.id}, which is linked to users.id ${existing.externalId}`);
    }
    const owner = await storage.getUserByClerkId(existing.id);
    if (owner && owner.id !== p.userId) {
      return row('failed', existing.id, `Clerk user ${existing.id} is already linked to users.id ${owner.id}`);
    }
    if (!existing.externalId) await withRetry(() => clerk.setExternalId(existing.id, String(p.userId)));
    clerkUserId = existing.id;
    outcome = 'linked_existing';
  }

  try {
    await storage.updateUser(p.userId, { clerkUserId });
  } catch (error) {
    return row('failed', clerkUserId, `created in Clerk but could not save the link here: ${errorText(error)} (re-run to retry; the Clerk user will be linked, not duplicated)`);
  }
  return row(outcome, clerkUserId, '');
}

/** The real Backend API, for the CLI. Imported lazily so tests never need a key. */
export async function backendClerkUsers(): Promise<ClerkUsersPort> {
  const { clerkClient } = await import('@clerk/express');
  return {
    async createUser(p) {
      const user = await clerkClient.users.createUser({
        externalId: String(p.userId),
        emailAddress: [p.email],
        emailAddressIdentificationStatus: [p.emailStatus],
        username: p.clerkUsername,
        firstName: p.firstName,
        lastName: p.lastName,
        ...(p.passwordDigest
          ? { passwordDigest: p.passwordDigest, passwordHasher: 'bcrypt' as const }
          : { skipPasswordRequirement: true }),
        skipLegalChecks: true,
        publicMetadata: p.superAdmin ? { role: SUPER_ADMIN_ROLE } : {},
      } as any);
      return { id: user.id };
    },
    async findByEmail(email) {
      const list = await clerkClient.users.getUserList({ emailAddress: [email] });
      const user = list.data[0];
      return user ? { id: user.id, externalId: user.externalId ?? null } : null;
    },
    async setExternalId(clerkUserId, externalId) {
      await clerkClient.users.updateUser(clerkUserId, { externalId });
    },
  };
}

export function toCsv(rows: ReportRow[]): string {
  const cell = (v: unknown) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = ['users_id', 'email', 'old_username', 'clerk_username', 'outcome', 'clerk_user_id', 'detail'];
  return [header.join(','), ...rows.map((r) => [r.userId, r.email, r.oldUsername, r.clerkUsername, r.outcome, r.clerkUserId, r.detail].map(cell).join(','))].join('\n') + '\n';
}
