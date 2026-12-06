import { Router, Request, Response } from 'express';
import { storage } from '../storage';
import { UserRole } from '@shared/schema';
import { logAuditEvent } from './auditLog';
import {
  auditSeedAccounts, disableAccount, enableAccount, isAccountDisabled, isSeedAccount,
} from '../utils/accountAccess';

/**
 * Admin control over whether an account may sign in.
 *
 * Disabling keeps the account and everything it owns but refuses its password,
 * ends its sessions and revokes its login links (utils/accountAccess.ts).
 *
 * Mounted at /api/admin/accounts behind authMiddleware + adminOnly; nothing
 * here re-checks the role.
 */
const router = Router();

/** GET /seed - the demo/seed accounts present and whether each still has a published password. */
router.get('/seed', async (_req: Request, res: Response) => {
  try {
    res.json(await auditSeedAccounts());
  } catch (error) {
    console.error('[ACCOUNT-ACCESS] Error auditing seed accounts:', error);
    res.status(500).json({ message: 'Error checking seed accounts' });
  }
});

/** POST /:id/disable  { reason?: string } */
router.post('/:id/disable', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: 'Invalid user ID' });

    const user = await storage.getUser(id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (id === req.userId) return res.status(400).json({ message: 'You cannot disable your own account' });
    if (isAccountDisabled(user)) return res.status(400).json({ message: 'This account is already disabled' });

    // Never leave the platform without an administrator who can sign in.
    if (user.role === UserRole.ADMIN) {
      const admins = (await storage.getAllUsers())
        .filter(u => u.role === UserRole.ADMIN && !isAccountDisabled(u) && u.id !== id);
      if (admins.length === 0) {
        return res.status(400).json({ message: 'This is the only active administrator and cannot be disabled' });
      }
    }

    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim().slice(0, 200)
      : 'Disabled by an administrator';
    await disableAccount(id, reason);

    await logAuditEvent(req, 'account_disabled', 'user', id, {
      username: user.username, reason, seedAccount: isSeedAccount(user),
    });

    res.json({ id, disabled: true, reason });
  } catch (error) {
    console.error('[ACCOUNT-ACCESS] Error disabling account:', error);
    res.status(500).json({ message: 'Error disabling account' });
  }
});

/** POST /:id/enable */
router.post('/:id/enable', async (req: Request, res: Response) => {
  try {
    const id = parseInt(req.params.id);
    if (isNaN(id)) return res.status(400).json({ message: 'Invalid user ID' });

    const user = await storage.getUser(id);
    if (!user) return res.status(404).json({ message: 'User not found' });
    if (!isAccountDisabled(user)) return res.status(400).json({ message: 'This account is not disabled' });

    await enableAccount(id);
    await logAuditEvent(req, 'account_enabled', 'user', id, { username: user.username });

    res.json({ id, disabled: false });
  } catch (error) {
    console.error('[ACCOUNT-ACCESS] Error enabling account:', error);
    res.status(500).json({ message: 'Error enabling account' });
  }
});

export default router;
