/**
 * GET /api/public/auth-config: what the browser needs to start Clerk.
 *
 * The publishable key is public by design (it is in every page that loads
 * Clerk). Serving it at runtime instead of baking it into the Vite build means
 * the client and the server always use the same instance, and moving from the
 * development to the production instance is one secret change with no rebuild.
 */
import { Router } from 'express';

const router = Router();

router.get('/', (_req, res) => {
  const publishableKey = process.env.CLERK_PUBLISHABLE_KEY || '';
  res.set('Cache-Control', 'no-store');
  res.json({
    provider: 'clerk',
    publishableKey: publishableKey || null,
    signInUrl: '/sign-in',
    signUpUrl: '/sign-up',
  });
});

export default router;
