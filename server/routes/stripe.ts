import { Router, Request, Response, NextFunction, RequestHandler, Express } from 'express';
import { storage } from '../storage';
import { StripeService, isStripeEnabled } from '../services/stripe';
import { SubscriptionPlan, SubscriptionStatus, type Subscription } from '@shared/schema';
import {
  actorFromRequest,
  isAdmin,
  parseId,
  targetsFromIds,
  targetFromSubscription,
  canManageBilling,
  getStoredCustomerId,
  setStoredCustomerId,
  metadataForTarget,
  type BillingActor,
  type BillingTarget,
} from '../utils/billingAccess';

const router = Router();

// Every route on this router acts for a signed-in user. authMiddleware (mounted
// in front of the router, see mountStripeRoutes) resolves the session; this
// guard makes the router fail closed if it is ever mounted without it.
// The webhook is NOT on this router: it is mounted separately, ahead of auth.
const requireUser = (req: Request, res: Response, next: NextFunction) => {
  if (!actorFromRequest(req)) {
    return res.status(401).json({ message: 'Unauthorized: Please log in' });
  }
  next();
};

const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
  const actor = actorFromRequest(req);
  if (!actor || !isAdmin(actor)) {
    return res.status(403).json({ message: 'Forbidden: Insufficient permissions' });
  }
  next();
};

router.use(requireUser);
router.use('/admin', requireAdmin);

/**
 * Load a subscription by route id and check the caller may act on it. The
 * owner comes from the stored row, never the request. Sends the error response
 * and returns null when the caller may not proceed.
 */
async function loadAuthorizedSubscription(req: Request, res: Response): Promise<Subscription | null> {
  const actor = actorFromRequest(req)!;
  const id = parseId(req.params.id);
  const subscription = id ? await storage.getSubscription(id) : undefined;

  if (!subscription) {
    res.status(404).json({ message: 'Subscription not found' });
    return null;
  }
  if (!(await canManageBilling(actor, targetFromSubscription(subscription)))) {
    res.status(403).json({ message: 'You do not have access to this subscription' });
    return null;
  }
  return subscription;
}

/**
 * The billing target a request body names (userId / teamId / organizationId),
 * defaulting to the caller themselves. Returns null when the caller may not act
 * on the named target.
 */
async function authorizedBodyTarget(actor: BillingActor, body: any): Promise<BillingTarget | null> {
  const [named] = targetsFromIds(body ?? {});
  const target = named ?? { kind: 'user' as const, id: actor.userId };
  return (await canManageBilling(actor, target)) ? target : null;
}

/**
 * The Stripe customer to bill for `target`: the one stored on the target's row.
 * A body-supplied customer id must match it, except for ADMIN, who may act on
 * any customer. Sends the error response and returns null on failure.
 */
async function resolveCustomerForTarget(
  actor: BillingActor,
  target: BillingTarget,
  requestedCustomerId: unknown,
  res: Response,
): Promise<string | null> {
  const stored = await getStoredCustomerId(target);
  const requested = typeof requestedCustomerId === 'string' && requestedCustomerId ? requestedCustomerId : null;

  if (requested && requested !== stored) {
    if (isAdmin(actor)) return requested;
    res.status(403).json({ message: 'You do not have access to this billing account' });
    return null;
  }
  if (!stored) {
    res.status(400).json({ message: 'No Stripe customer on file; create one first' });
    return null;
  }
  return stored;
}

// Middleware to check if Stripe is enabled
const stripeEnabledMiddleware = (req: Request, res: Response, next: Function) => {
  // Special cases: Allow these endpoints to work even when Stripe is disabled
  if (req.path.includes('/admin/free-access/') || 
      req.path.includes('/admin/revoke-free-access/') ||
      req.path === '/validate-config') {
    console.log('🔍 Allowing endpoint to bypass Stripe check:', req.path);
    return next();
  }
  
  if (!isStripeEnabled) {
    return res.status(503).json({
      message: 'Stripe integration is disabled. Please set STRIPE_SECRET_KEY or STRIPESECRETKEY in your environment variables.'
    });
  }
  next();
};

// All routes should check if Stripe is enabled
router.use(stripeEnabledMiddleware);

// Check Stripe API connectivity and configuration 
// Admin-only: it reports key presence and the full price list.
router.get('/validate-config', requireAdmin, async (req: Request, res: Response) => {
  try {
    // Add publishable key for direct client-side access
    const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPEPUBLISHABLEKEY || '';
    
    if (!isStripeEnabled) {
      console.log('⚠️ Stripe integration is disabled');
      
      return res.json({
        enabled: false,
        message: 'Stripe integration is disabled. Missing STRIPE_SECRET_KEY or STRIPESECRETKEY environment variable.',
        publishableKey,
        env: {
          hasSecretKey: !!(process.env.STRIPE_SECRET_KEY || process.env.STRIPESECRETKEY),
          hasPublishableKey: !!(process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPEPUBLISHABLEKEY),
          hasWebhookSecret: !!(process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPEWEBHOOKSECRET),
        },
        prices: {
          INDIVIDUAL: process.env.STRIPE_PRICE_INDIVIDUAL || process.env.STRIPEPRICE_INDIVIDUAL || 'price_individual',
          TEAM: process.env.STRIPE_PRICE_TEAM || process.env.STRIPEPRICE_TEAM || 'price_team',
          TEAM_MEMBER: process.env.STRIPE_PRICE_TEAM_MEMBER || process.env.STRIPEPRICE_TEAM_MEMBER || 'price_team_member',
          ORGANIZATION: process.env.STRIPE_PRICE_ORGANIZATION || process.env.STRIPEPRICE_ORGANIZATION || 'price_organization',
          ORGANIZATION_MEMBER: process.env.STRIPE_PRICE_ORGANIZATION_MEMBER || process.env.STRIPEPRICE_ORGANIZATION_MEMBER || 'price_organization_member',
        }
      });
    }
    
    // Make API calls to validate connectivity and fetch prices
    console.log('🔍 Stripe is enabled, listing products...');
    const products = await StripeService.listProducts();
    console.log(`✅ Found ${products?.length || 0} products in Stripe`);
    
    // Get actual prices from Stripe
    console.log('🔍 Fetching actual price IDs from Stripe...');
    const prices = await StripeService.listPrices();
    
    // Get price IDs from environment variables or set defaults
    // These will be updated by the stripeProductsManager UI
    let individualPriceId = process.env.STRIPE_PRICE_INDIVIDUAL || null; 
    let teamPriceId = process.env.STRIPE_PRICE_TEAM || null;
    let teamMemberPriceId = process.env.STRIPE_PRICE_TEAM_MEMBER || null;
    let organizationPriceId = process.env.STRIPE_PRICE_ORGANIZATION || null;
    let organizationMemberPriceId = process.env.STRIPE_PRICE_ORGANIZATION_MEMBER || null;
    
    // If we have prices from Stripe, but don't have environment variables set yet
    if (prices && prices.length > 0) {
      console.log('✅ Available prices in Stripe:', prices.length);
      
      // Use the first price as fallback only if not set in environment
      if (!individualPriceId) {
        console.log('No STRIPE_PRICE_INDIVIDUAL set, using first price as fallback');
        individualPriceId = prices[0].id;
      }
      
      if (!teamPriceId) {
        console.log('No STRIPE_PRICE_TEAM set, using first price as fallback');
        teamPriceId = prices[0].id;
      }
      
      if (!teamMemberPriceId) {
        console.log('No STRIPE_PRICE_TEAM_MEMBER set, using first price as fallback');
        teamMemberPriceId = prices[0].id;
      }
      
      if (!organizationPriceId) {
        console.log('No STRIPE_PRICE_ORGANIZATION set, using first price as fallback');
        organizationPriceId = prices[0].id; 
      }
      
      if (!organizationMemberPriceId) {
        console.log('No STRIPE_PRICE_ORGANIZATION_MEMBER set, using first price as fallback');
        organizationMemberPriceId = prices[0].id;
      }
      
      // Log what we're using
      console.log('Using price IDs:', {
        individual: individualPriceId,
        team: teamPriceId,
        teamMember: teamMemberPriceId,
        organization: organizationPriceId,
        organizationMember: organizationMemberPriceId
      });
    }
    
    res.json({
      enabled: true,
      message: 'Stripe API connection successful',
      publishableKey,
      products: products?.length || 0,
      pricesCount: prices?.length || 0,
      env: {
        hasSecretKey: !!(process.env.STRIPE_SECRET_KEY || process.env.STRIPESECRETKEY),
        hasPublishableKey: !!(process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPEPUBLISHABLEKEY),
        hasWebhookSecret: !!(process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPEWEBHOOKSECRET),
      },
      prices: {
        INDIVIDUAL: individualPriceId,
        TEAM: teamPriceId,
        TEAM_MEMBER: teamMemberPriceId, 
        ORGANIZATION: organizationPriceId,
        ORGANIZATION_MEMBER: organizationMemberPriceId,
      },
      allPrices: prices?.map(p => ({
        id: p.id,
        productName: typeof p.product === 'object' && p.product !== null && 'name' in p.product ? p.product.name : p.product,
        amount: p.unit_amount,
        currency: p.currency,
        interval: p.recurring?.interval
      }))
    });
  } catch (error) {
    console.error('❌ Error validating Stripe configuration:', error);
    let errorMessage = 'Failed to connect to Stripe API';
    
    if (error instanceof Error) {
      errorMessage = error.message;
      console.error('- Error message:', error.message);
      console.error('- Error stack:', error.stack);
    }
    
    // Add publishable key for direct client-side access even in error case
    const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPEPUBLISHABLEKEY || '';
    
    res.status(500).json({
      enabled: false,
      message: errorMessage,
      error: error instanceof Error ? error.message : 'Unknown error',
      publishableKey,
      env: {
        hasSecretKey: !!(process.env.STRIPE_SECRET_KEY || process.env.STRIPESECRETKEY),
        hasPublishableKey: !!(process.env.STRIPE_PUBLISHABLE_KEY || process.env.STRIPEPUBLISHABLEKEY),
        hasWebhookSecret: !!(process.env.STRIPE_WEBHOOK_SECRET || process.env.STRIPEWEBHOOKSECRET),
      }
    });
  }
});

// Create a Stripe customer
router.post('/customers', async (req: Request, res: Response) => {
  try {
    const actor = actorFromRequest(req)!;
    const { name, email } = req.body;

    if (!name || !email) {
      return res.status(400).json({ message: 'Name and email are required' });
    }

    // Body-supplied ids the caller does not own are ignored; with none left,
    // the customer is the caller's own.
    let target: BillingTarget = { kind: 'user', id: actor.userId };
    for (const candidate of targetsFromIds(req.body)) {
      if (await canManageBilling(actor, candidate)) {
        target = candidate;
        break;
      }
    }

    // Never replace a customer already on file: that would orphan its
    // subscriptions and payment methods.
    const existing = await getStoredCustomerId(target);
    if (existing) {
      return res.status(200).json({ customerId: existing });
    }

    const customer = await StripeService.createCustomer(name, email, metadataForTarget(target));

    if (!customer) {
      return res.status(500).json({ message: 'Failed to create Stripe customer' });
    }

    await setStoredCustomerId(target, customer.id);

    res.status(201).json({ customerId: customer.id });
  } catch (error) {
    console.error('❌ Error creating customer:', error);
    res.status(500).json({ message: 'Failed to create Stripe customer' });
  }
});

// Create a subscription directly, bypassing Checkout.
// Admin-only: the body sets trialDays and plan, so any other caller could grant
// themselves an unpaid trial of any length on any plan. Customers subscribe
// through POST /checkout, where Stripe collects payment.
router.post('/subscriptions', requireAdmin, async (req: Request, res: Response) => {
  try {
    const { 
      stripeCustomerId, 
      priceId, 
      quantity = 1, 
      trialDays = 14,
      userId,
      teamId,
      organizationId,
      plan = SubscriptionPlan.INDIVIDUAL
    } = req.body;
    
    if (!stripeCustomerId || !priceId) {
      return res.status(400).json({ message: 'Customer ID and price ID are required' });
    }
    
    // Create metadata to associate subscription with our system
    const metadata: any = {};
    if (userId) metadata.userId = userId;
    if (teamId) metadata.teamId = teamId;
    if (organizationId) metadata.organizationId = organizationId;
    
    const stripeSubscription = await StripeService.createSubscription(
      stripeCustomerId,
      priceId,
      quantity,
      trialDays,
      metadata
    );

    if (!stripeSubscription) {
      return res.status(500).json({ message: 'Failed to create Stripe subscription' });
    }

    // Get current period from subscription items (Stripe v18+)
    const firstItem = stripeSubscription.items.data[0];

    // Create subscription record in the database
    const subscription = await storage.createSubscription({
      stripeCustomerId,
      stripeSubscriptionId: stripeSubscription.id,
      plan,
      status: stripeSubscription.status as any,
      priceId,
      quantity,
      trialEndsAt: stripeSubscription.trial_end ? new Date(stripeSubscription.trial_end * 1000) : null,
      startsAt: stripeSubscription.start_date ? new Date(stripeSubscription.start_date * 1000) : null,
      currentPeriodStart: firstItem ? new Date(firstItem.current_period_start * 1000) : new Date(),
      currentPeriodEnd: firstItem ? new Date(firstItem.current_period_end * 1000) : new Date(),
      userId: userId || null,
      teamId: teamId || null,
      organizationId: organizationId || null
    });
    
    res.status(201).json(subscription);
  } catch (error) {
    console.error('❌ Error creating subscription:', error);
    res.status(500).json({ message: 'Failed to create subscription' });
  }
});

// Cancel a subscription
router.post('/subscriptions/:id/cancel', async (req: Request, res: Response) => {
  try {
    const { cancelAtPeriodEnd = true } = req.body;
    
    // Owner is derived from the stored row, not the request
    const subscription = await loadAuthorizedSubscription(req, res);
    if (!subscription) return;
    
    if (!subscription.stripeSubscriptionId) {
      return res.status(400).json({ message: 'Subscription has no Stripe subscription ID' });
    }

    // Cancel in Stripe
    const stripeSubscription = await StripeService.cancelSubscription(
      subscription.stripeSubscriptionId,
      cancelAtPeriodEnd
    );
    
    // Update subscription status in database
    const updatedSubscription = await storage.updateSubscription(subscription.id, {
      status: cancelAtPeriodEnd ? SubscriptionStatus.CANCELED : SubscriptionStatus.EXPIRED,
      canceledAt: new Date(),
      endedAt: cancelAtPeriodEnd ? null : new Date()
    });
    
    res.json(updatedSubscription);
  } catch (error) {
    console.error('❌ Error canceling subscription:', error);
    res.status(500).json({ message: 'Failed to cancel subscription' });
  }
});

// Reactivate a subscription
router.post('/subscriptions/:id/reactivate', async (req: Request, res: Response) => {
  try {
    
    // Owner is derived from the stored row, not the request
    const subscription = await loadAuthorizedSubscription(req, res);
    if (!subscription) return;
    
    // Only canceled subscriptions (not yet expired) can be reactivated
    if (subscription.status !== SubscriptionStatus.CANCELED) {
      return res.status(400).json({ 
        message: 'Only canceled subscriptions can be reactivated' 
      });
    }
    
    if (!subscription.stripeSubscriptionId) {
      return res.status(400).json({ message: 'Subscription has no Stripe subscription ID' });
    }

    // Reactivate in Stripe
    const stripeSubscription = await StripeService.reactivateSubscription(
      subscription.stripeSubscriptionId
    );
    
    // Update subscription status in database
    const updatedSubscription = await storage.updateSubscription(subscription.id, {
      status: SubscriptionStatus.ACTIVE,
      canceledAt: null
    });
    
    res.json(updatedSubscription);
  } catch (error) {
    console.error('❌ Error reactivating subscription:', error);
    res.status(500).json({ message: 'Failed to reactivate subscription' });
  }
});

// Update subscription quantity
router.patch('/subscriptions/:id/quantity', async (req: Request, res: Response) => {
  try {
    const { quantity } = req.body;
    
    if (!quantity || quantity < 1) {
      return res.status(400).json({ message: 'Valid quantity is required' });
    }
    
    // Owner is derived from the stored row, not the request
    const subscription = await loadAuthorizedSubscription(req, res);
    if (!subscription) return;
    
    if (!subscription.stripeSubscriptionId) {
      return res.status(400).json({ message: 'Subscription has no Stripe subscription ID' });
    }

    // Update in Stripe
    const existingSub = await StripeService.getSubscription(subscription.stripeSubscriptionId);
    if (!existingSub) {
      return res.status(500).json({ message: 'Failed to retrieve Stripe subscription' });
    }

    const stripeSubscription = await StripeService.updateSubscription(
      subscription.stripeSubscriptionId,
      {
        items: [
          {
            id: existingSub.items.data[0].id,
            quantity
          }
        ]
      }
    );
    
    // Update subscription in database
    const updatedSubscription = await storage.updateSubscription(subscription.id, {
      quantity
    });
    
    res.json(updatedSubscription);
  } catch (error) {
    console.error('❌ Error updating subscription quantity:', error);
    res.status(500).json({ message: 'Failed to update subscription quantity' });
  }
});

// Get user subscription
router.get('/subscriptions/user/:userId', async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.userId);
    
    // Check access before the lookup, so outsiders can't probe which ids exist
    if (!id || !(await canManageBilling(actorFromRequest(req)!, { kind: 'user', id }))) {
      return res.status(403).json({ message: 'You do not have access to this subscription' });
    }
    
    // Get subscription from database
    const subscription = await storage.getUserSubscription(id);
    
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }
    
    res.json(subscription);
  } catch (error) {
    console.error('❌ Error getting user subscription:', error);
    res.status(500).json({ message: 'Failed to get user subscription' });
  }
});

// Get team subscription
router.get('/subscriptions/team/:teamId', async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.teamId);
    
    // Check access before the lookup, so outsiders can't probe which ids exist
    if (!id || !(await canManageBilling(actorFromRequest(req)!, { kind: 'team', id }))) {
      return res.status(403).json({ message: 'You do not have access to this subscription' });
    }
    
    // Get subscription from database
    const subscription = await storage.getTeamSubscription(id);
    
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }
    
    res.json(subscription);
  } catch (error) {
    console.error('❌ Error getting team subscription:', error);
    res.status(500).json({ message: 'Failed to get team subscription' });
  }
});

// Get organization subscription
router.get('/subscriptions/organization/:organizationId', async (req: Request, res: Response) => {
  try {
    const id = parseId(req.params.organizationId);
    
    // Check access before the lookup, so outsiders can't probe which ids exist
    if (!id || !(await canManageBilling(actorFromRequest(req)!, { kind: 'organization', id }))) {
      return res.status(403).json({ message: 'You do not have access to this subscription' });
    }
    
    // Get subscription from database
    const subscription = await storage.getOrganizationSubscription(id);
    
    if (!subscription) {
      return res.status(404).json({ message: 'Subscription not found' });
    }
    
    res.json(subscription);
  } catch (error) {
    console.error('❌ Error getting organization subscription:', error);
    res.status(500).json({ message: 'Failed to get organization subscription' });
  }
});

// Create a checkout session
router.post('/checkout', async (req: Request, res: Response) => {
  try {
    console.log('🔍 Received checkout request with body:', JSON.stringify(req.body, null, 2));
    
    const actor = actorFromRequest(req)!;
    const {
      priceId,
      quantity = 1,
      successUrl,
      cancelUrl,
    } = req.body;

    if (!priceId || !successUrl || !cancelUrl) {
      console.error('❌ Missing required fields for checkout:', {
        hasPriceId: !!priceId,
        hasSuccessUrl: !!successUrl,
        hasCancelUrl: !!cancelUrl
      });

      return res.status(400).json({
        message: 'Price ID, success URL, and cancel URL are required'
      });
    }

    // Whose subscription this is: the user/team/org the body names (or the
    // caller), checked against the caller's role and membership.
    const target = await authorizedBodyTarget(actor, req.body);
    if (!target) {
      return res.status(403).json({ message: 'You do not have access to this billing account' });
    }

    const stripeCustomerId = await resolveCustomerForTarget(actor, target, req.body.stripeCustomerId, res);
    if (!stripeCustomerId) return;

    // The webhook attaches the resulting subscription to whatever this metadata
    // names, so it must come from the authorized target, never the raw body.
    const metadata = metadataForTarget(target);

    console.log('🔍 Creating checkout session with params:', {
      stripeCustomerId,
      priceId,
      quantity,
      metadata
    });
    
    const session = await StripeService.createCheckoutSession(
      stripeCustomerId,
      priceId,
      quantity,
      successUrl,
      cancelUrl,
      metadata
    );
    
    if (!session) {
      console.error('❌ Stripe service returned null session');
      return res.status(500).json({ message: 'Failed to create checkout session - Stripe integration may be disabled' });
    }
    
    console.log('✅ Checkout session created successfully:', { 
      sessionId: session.id, 
      url: session.url 
    });
    
    res.json({ sessionId: session.id, url: session.url });
  } catch (error) {
    console.error('❌ Error creating checkout session:', error);
    
    // Get more detailed error information
    let errorMessage = 'Failed to create checkout session';
    if (error instanceof Error) {
      errorMessage = error.message;
      console.error('Error details:', error.message);
      console.error('Error stack:', error.stack);
    }
    
    res.status(500).json({ 
      message: errorMessage,
      error: error instanceof Error ? error.message : 'Unknown error'
    });
  }
});

// Create a billing portal session
router.post('/billing-portal', async (req: Request, res: Response) => {
  try {
    const actor = actorFromRequest(req)!;
    const { returnUrl } = req.body;

    if (!returnUrl) {
      return res.status(400).json({
        message: 'Return URL is required'
      });
    }

    // The portal exposes the customer's invoices and payment methods, so the
    // customer must belong to a target the caller may manage.
    const target = await authorizedBodyTarget(actor, req.body);
    if (!target) {
      return res.status(403).json({ message: 'You do not have access to this billing account' });
    }

    const stripeCustomerId = await resolveCustomerForTarget(actor, target, req.body.stripeCustomerId, res);
    if (!stripeCustomerId) return;

    const session = await StripeService.createBillingPortalSession(
      stripeCustomerId,
      returnUrl
    );

    if (!session) {
      return res.status(500).json({ message: 'Failed to create billing portal session' });
    }

    res.json({ url: session.url });
  } catch (error) {
    console.error('❌ Error creating billing portal session:', error);
    res.status(500).json({ message: 'Failed to create billing portal session' });
  }
});

// Admin routes

// Grant free access to user
router.post('/admin/free-access/:userId', async (req: Request, res: Response) => {
  try {
    console.log('🔍 Grant Free Access - Starting process for userId:', req.params.userId);
    const { userId } = req.params;
    
    console.log('🔍 Grant Free Access - Fetching user with ID:', userId);
    const user = await storage.getUser(parseInt(userId, 10));
    
    if (!user) {
      console.warn('⚠️ Grant Free Access - User not found with ID:', userId);
      return res.status(404).json({ message: 'User not found' });
    }
    
    console.log('🔍 Grant Free Access - User found:', user.username);
    
    // Check if the user already has a paid subscription
    console.log('🔍 Grant Free Access - Checking for existing subscription for user ID:', user.id);
    const existingSubscription = await storage.getUserSubscription(user.id);
    
    console.log('🔍 Grant Free Access - Existing subscription found:', existingSubscription ? 'Yes' : 'No');
    
    if (existingSubscription) {
      console.log('🔍 Grant Free Access - Subscription status:', existingSubscription.status);
    }
    
    if (existingSubscription && 
        existingSubscription.status !== SubscriptionStatus.EXPIRED && 
        existingSubscription.status !== SubscriptionStatus.CANCELED) {
      console.log('🔍 Grant Free Access - Active subscription found, attempting to cancel');
      
      try {
        // Only attempt to cancel if Stripe is enabled and subscription has a valid Stripe ID
        if (isStripeEnabled && existingSubscription.stripeSubscriptionId) {
          console.log('🔍 Grant Free Access - Canceling Stripe subscription with ID:', existingSubscription.stripeSubscriptionId);
          await StripeService.cancelSubscription(existingSubscription.stripeSubscriptionId, false);
          console.log('✅ Grant Free Access - Successfully canceled Stripe subscription');
        } else {
          console.log('⚠️ Grant Free Access - Skipping Stripe cancellation:', 
                    isStripeEnabled ? 'No valid Stripe subscription ID' : 'Stripe integration is disabled');
        }
      } catch (stripeError) {
        console.warn('⚠️ Grant Free Access - Could not cancel Stripe subscription, continuing anyway:', stripeError);
        // Continue execution even if the Stripe API call fails
      }
      
      console.log('🔍 Grant Free Access - Updating subscription status in database');
      // Update subscription status in database
      try {
        await storage.updateSubscription(existingSubscription.id, {
          status: SubscriptionStatus.EXPIRED,
          endedAt: new Date()
        });
        console.log('✅ Grant Free Access - Successfully updated subscription status in database');
      } catch (updateError) {
        console.error('❌ Grant Free Access - Failed to update subscription status:', updateError);
        throw updateError;
      }
    }
    
    console.log('🔍 Grant Free Access - Updating user to have free access');
    // Update user to have free access
    try {
      const updatedUser = await storage.updateUser(user.id, { hasFreeAccess: true });
      console.log('✅ Grant Free Access - Successfully updated user with free access');
      
      res.json({ success: true, user: updatedUser });
    } catch (updateError) {
      console.error('❌ Grant Free Access - Failed to update user with free access:', updateError);
      throw updateError;
    }
  } catch (error) {
    console.error('❌ Error granting free access:', error);
    res.status(500).json({ message: 'Failed to grant free access', error: error instanceof Error ? error.message : 'Unknown error' });
  }
});

// Revoke free access from user
router.post('/admin/revoke-free-access/:userId', async (req: Request, res: Response) => {
  try {
    const { userId } = req.params;
    const user = await storage.getUser(parseInt(userId, 10));
    
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }
    
    // Update user to remove free access
    const updatedUser = await storage.updateUser(user.id, { hasFreeAccess: false });
    
    res.json({ success: true, user: updatedUser });
  } catch (error) {
    console.error('❌ Error revoking free access:', error);
    res.status(500).json({ message: 'Failed to revoke free access' });
  }
});

// Webhook endpoint for Stripe events.
// Deliberately NOT on the authenticated router: Stripe calls it with no
// session, and the signature check below is its authentication.
export const stripeWebhookHandler = async (req: Request, res: Response) => {
  if (!isStripeEnabled) {
    return res.status(503).json({ message: 'Stripe integration is disabled' });
  }

  const signature = req.headers['stripe-signature'] as string;
  
  if (!signature) {
    return res.status(400).json({ message: 'Stripe signature is missing' });
  }

  // Stripe signature verification must run against the exact raw bytes of the
  // request body. The global express.json() parser captures these into
  // req.rawBody for this path (see server/index.ts). If it is missing, fail
  // closed rather than passing the parsed object, which can never verify.
  const rawBody = (req as any).rawBody as string | undefined;
  if (!rawBody) {
    console.error('❌ Stripe webhook: raw request body unavailable; cannot verify signature');
    return res.status(400).json({ message: 'Webhook raw body missing' });
  }

  try {
    const result = await StripeService.handleWebhookEvent(
      rawBody,
      signature
    );
    
    if (result.status === 'error') {
      console.error('❌ Webhook error:', result.error);
      return res.status(400).json({ message: 'Webhook error', error: result.error });
    }
    
    res.json({ received: true });
  } catch (error) {
    console.error('❌ Error handling webhook:', error);
    res.status(500).json({ message: 'Failed to handle webhook' });
  }
};

/**
 * Mount the Stripe API. The webhook goes first and unauthenticated (Stripe
 * signs it); everything else sits behind `authenticate`, which must populate
 * req.userId / userRole / teamId / organizationId as authMiddleware does.
 */
export function mountStripeRoutes(app: Express, authenticate: RequestHandler): void {
  app.post('/api/stripe/webhook', stripeWebhookHandler);
  app.use('/api/stripe', authenticate, router);
}

export default router;