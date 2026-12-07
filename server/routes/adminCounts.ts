import { Router, Request, Response } from 'express';
import { storage } from '../storage';
import { countMembership } from '../utils/membershipCounts';

const router = Router();

/**
 * GET / - how many teams and users each organization has, and how many
 * members each team has. A platform admin gets every organization; a company
 * admin gets their own.
 */
router.get('/', async (req: Request, res: Response) => {
  try {
    const userId = (req as any).userId ?? (req.session as any)?.userId;
    const caller = userId ? await storage.getUser(userId) : undefined;
    if (!caller) return res.status(401).json({ message: 'Unauthorized' });

    if (caller.role === 'admin') {
      const [users, teams] = await Promise.all([storage.getAllUsers(), storage.getTeams()]);
      return res.json(countMembership(users, teams));
    }

    if (caller.role === 'company_admin') {
      if (!caller.organizationId) return res.json(countMembership([], []));
      const [users, teams] = await Promise.all([
        storage.getUsersByOrganization(caller.organizationId),
        storage.getTeams(caller.organizationId),
      ]);
      return res.json(countMembership(users, teams));
    }

    res.status(403).json({ message: 'Insufficient permissions' });
  } catch (error) {
    console.error('[ADMIN_COUNTS] Error counting members:', error);
    res.status(500).json({ message: 'Error counting members' });
  }
});

export default router;
