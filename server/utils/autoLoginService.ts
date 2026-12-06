import crypto from 'crypto';
import { storage } from '../storage';
import { AutoLoginToken } from '../../shared/schema';

/**
 * Token validation result type
 */
export type AutoLoginValidationResult = {
  valid: boolean;
  userId: number | null;
  tokenId: number | null;
  reason?: string;
};

/**
 * Expiration duration options for auto-login tokens. `null` used to mean
 * "never expires"; it now means "the longest allowed".
 */
export type ExpirationOption = '15m' | '1h' | '24h' | '7d' | '30d' | null;

export const EXPIRATION_OPTIONS: ExpirationOption[] = ['15m', '1h', '24h', '7d', '30d', null];

const DURATION_MS: Record<Exclude<ExpirationOption, null>, number> = {
  '15m': 15 * 60 * 1000,
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};

/**
 * The longest an auto-login link may live, in days. A link signs its holder
 * in as someone else with no password, so none is allowed to last forever.
 * Default 30; override with AUTO_LOGIN_MAX_DAYS.
 */
export function maxLifetimeDays(): number {
  const configured = Number(process.env.AUTO_LOGIN_MAX_DAYS);
  return Number.isFinite(configured) && configured > 0 ? configured : 30;
}

/** When a link created at `from` with the requested duration expires: never later than the maximum. */
export function expiryFor(expiresIn: ExpirationOption, from: Date = new Date()): Date {
  const max = maxLifetimeDays() * 24 * 60 * 60 * 1000;
  const requested = expiresIn ? DURATION_MS[expiresIn] : max;
  return new Date(from.getTime() + Math.min(requested, max));
}

/**
 * Where an existing link stands against the policy.
 *  - ok:         has an expiry
 *  - unused:     no expiry and never used - revoked automatically
 *  - in_use:     no expiry and has been used - left working until an admin
 *                decides (revoke it, or give it an expiry)
 */
export type AutoLoginReview = 'ok' | 'unused' | 'in_use';

export function reviewStatus(token: Pick<AutoLoginToken, 'expiresAt' | 'useCount' | 'lastUsedAt'>): AutoLoginReview {
  if (token.expiresAt !== null) return 'ok';
  return (token.useCount || 0) > 0 || token.lastUsedAt !== null ? 'in_use' : 'unused';
}

export interface AutoLoginPolicyResult {
  /** Ids of never-used, never-expiring links that were revoked. */
  revoked: number[];
  /** Ids of never-expiring links that are in use and were left alone. */
  needsReview: number[];
}

export class AutoLoginService {
  /**
   * Generates a cryptographically secure auto-login token for a user.
   * Only system admins should call this (enforced at the route level).
   *
   * @param userId - Target user who will be able to log in with this token
   * @param createdByUserId - Admin user who is creating the token
   * @param expiresIn - Expiration duration: '15m', '1h', '24h', '7d', '30d', or null for the maximum
   * @param label - Optional admin-provided label/note for this token
   * @returns The token string and the full AutoLoginToken record
   */
  async generateToken(
    userId: number,
    createdByUserId: number,
    expiresIn: ExpirationOption,
    label?: string
  ): Promise<{ token: string; autoLoginToken: AutoLoginToken }> {
    // Generate a 48-byte cryptographically secure random token (96 hex chars)
    const token = crypto.randomBytes(48).toString('hex');

    // Every new link expires; the longest allowed is maxLifetimeDays().
    const expiresAt = expiryFor(expiresIn);

    const autoLoginToken = await storage.createAutoLoginToken({
      token,
      userId,
      createdByUserId,
      expiresAt,
      label: label || null,
    });

    console.log(
      `[AUTO-LOGIN] Token generated for user ID ${userId} by admin ID ${createdByUserId}, ` +
      `expires: ${expiresAt.toISOString()}, ` +
      `token: ${token.substring(0, 10)}...`
    );

    return { token, autoLoginToken };
  }

  /**
   * Validates an auto-login token.
   * Checks: existence, not revoked, not expired.
   * Uses timing-safe comparison to prevent timing attacks.
   *
   * @param token - The token string to validate
   * @returns Validation result with userId if valid
   */
  async validateToken(token: string): Promise<AutoLoginValidationResult> {
    const trimmedToken = token.trim();

    const tokenRecord = await storage.getAutoLoginTokenByToken(trimmedToken);

    if (!tokenRecord) {
      console.log(`[AUTO-LOGIN] Token not found: ${trimmedToken.substring(0, 10)}...`);
      return { valid: false, userId: null, tokenId: null, reason: 'not_found' };
    }

    // Use timing-safe comparison to prevent timing attacks
    try {
      const tokenBuffer = Buffer.from(trimmedToken, 'utf-8');
      const storedBuffer = Buffer.from(tokenRecord.token, 'utf-8');
      if (tokenBuffer.length !== storedBuffer.length || !crypto.timingSafeEqual(tokenBuffer, storedBuffer)) {
        console.log(`[AUTO-LOGIN] Token mismatch: ${trimmedToken.substring(0, 10)}...`);
        return { valid: false, userId: null, tokenId: null, reason: 'not_found' };
      }
    } catch {
      return { valid: false, userId: null, tokenId: null, reason: 'not_found' };
    }

    // Check if revoked
    if (tokenRecord.revokedAt !== null) {
      console.log(`[AUTO-LOGIN] Token is revoked: ${trimmedToken.substring(0, 10)}...`);
      return { valid: false, userId: null, tokenId: tokenRecord.id, reason: 'revoked' };
    }

    // Check if expired. A null expiresAt is a link from before the lifetime
    // policy that is still in use; see enforcePolicy().
    if (tokenRecord.expiresAt !== null) {
      const now = new Date();
      const expiresAt = new Date(tokenRecord.expiresAt);
      if (now > expiresAt) {
        console.log(`[AUTO-LOGIN] Token is expired: ${trimmedToken.substring(0, 10)}...`);
        // Trigger background cleanup
        this.cleanupExpiredTokens().catch(err =>
          console.error('[AUTO-LOGIN] Error cleaning up expired tokens:', err)
        );
        return { valid: false, userId: null, tokenId: tokenRecord.id, reason: 'expired' };
      }
    }

    console.log(`[AUTO-LOGIN] Valid token for user ID ${tokenRecord.userId}: ${trimmedToken.substring(0, 10)}...`);
    return { valid: true, userId: tokenRecord.userId, tokenId: tokenRecord.id };
  }

  /**
   * Records a token usage (increments useCount, updates lastUsedAt).
   *
   * @param tokenId - The ID of the token record
   */
  async recordUsage(tokenId: number): Promise<void> {
    const tokenRecord = await storage.getAutoLoginToken(tokenId);
    if (!tokenRecord) return;

    await storage.updateAutoLoginToken(tokenId, {
      useCount: (tokenRecord.useCount || 0) + 1,
      lastUsedAt: new Date(),
    });

    console.log(`[AUTO-LOGIN] Token usage recorded for token ID ${tokenId}, use count: ${(tokenRecord.useCount || 0) + 1}`);
  }

  /**
   * Revokes a token by setting the revokedAt timestamp.
   *
   * @param id - The ID of the token to revoke
   */
  async revokeToken(id: number): Promise<void> {
    await storage.updateAutoLoginToken(id, {
      revokedAt: new Date(),
    });
    console.log(`[AUTO-LOGIN] Token ID ${id} revoked`);
  }

  /**
   * Gives a link the maximum lifetime, counted from now. The alternative to
   * revoking a link that has no expiry but is still relied on.
   */
  async applyMaxLifetime(id: number): Promise<Date> {
    const expiresAt = expiryFor(null);
    await storage.updateAutoLoginToken(id, { expiresAt });
    console.log(`[AUTO-LOGIN] Token ID ${id} now expires ${expiresAt.toISOString()}`);
    return expiresAt;
  }

  /**
   * Applies the lifetime policy to links created before it existed (run at
   * boot; idempotent).
   *
   * A link with no expiry that was never used is revoked: nothing depends on
   * it. One that HAS been used is deliberately left working - revoking it
   * would lock someone out - and reported, so an administrator can revoke it
   * or give it an expiry.
   */
  async enforcePolicy(): Promise<AutoLoginPolicyResult> {
    const result: AutoLoginPolicyResult = { revoked: [], needsReview: [] };
    for (const token of await storage.getActiveAutoLoginTokens()) {
      const status = reviewStatus(token);
      if (status === 'unused') {
        await this.revokeToken(token.id);
        result.revoked.push(token.id);
      } else if (status === 'in_use') {
        result.needsReview.push(token.id);
      }
    }
    return result;
  }

  /**
   * Cleans up expired tokens from storage.
   * Tokens with null expiresAt (indefinite) are never cleaned up automatically.
   */
  async cleanupExpiredTokens(): Promise<void> {
    try {
      const allTokens = await storage.getActiveAutoLoginTokens();
      const now = new Date();
      let cleaned = 0;

      for (const token of allTokens) {
        if (token.expiresAt !== null && new Date(token.expiresAt) < now) {
          await storage.deleteAutoLoginToken(token.id);
          cleaned++;
        }
      }

      if (cleaned > 0) {
        console.log(`[AUTO-LOGIN] Cleaned up ${cleaned} expired tokens`);
      }
    } catch (error) {
      console.error('[AUTO-LOGIN] Error cleaning up expired tokens:', error);
    }
  }
}

export const autoLoginService = new AutoLoginService();
