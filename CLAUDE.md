# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Replit Environment Warning

**DO NOT modify Replit configuration files:** `.replit`, `replit.nix`, or `.config/` directory.

## Project Overview

SmartScheduler is a full-stack scheduling/calendar application with React frontend and Express backend, using PostgreSQL/Drizzle ORM. Features: calendar integrations (Google, Outlook, iCal), booking links with team scheduling, Stripe subscriptions, and role-based access control.

## Commands

```bash
npm run dev              # Start development server (tsx watches server/index.ts)
npm run db:push          # Push schema changes to database (drizzle-kit)
npm run build            # Build client (Vite) and server (esbuild)
npm run check            # TypeScript type checking
npm start                # Run production build (requires DATABASE_URL)

# E2E Tests (Playwright) - not available in Replit, use GitHub Actions or run locally
npm test                 # Run all tests (126 tests × 3 browsers)
npm run test:chromium    # Single browser
npm run test:ui          # Interactive UI mode
npm run test:debug       # Debug mode
npx playwright test -g "test name"  # Run specific test

# Unit tests
tsx server/tests/<test-file>.ts
```

## Architecture

```
/client/src/              - React frontend (Vite + TypeScript)
  ├── pages/              - Page components
  ├── components/         - Reusable components by feature
  ├── hooks/              - Custom hooks (useEvents, useCalendarIntegration)
  ├── context/            - React contexts (UserContext, TutorialContext)
  └── lib/                - Utilities (queryClient, calendar-utils)

/server/                  - Express backend
  ├── index.ts            - Entry point, session/database setup
  ├── routes.ts           - Main routes file (~8000 lines, monolithic)
  ├── routes/             - Modular route files (bookingPaths, stripe)
  ├── storage.ts          - Storage interface (IStorage)
  ├── postgresStorage.ts  - PostgreSQL implementation
  ├── memStorage.ts       - In-memory dev implementation
  ├── calendarServices/   - Google/Outlook calendar integration classes
  └── utils/              - Business logic (email, scheduling, auth)

/shared/schema.ts         - Drizzle ORM schema definitions
/e2e/                     - Playwright E2E tests (see e2e/README.md)
```

## Key Patterns

**Authentication:** Clerk (see "Sign-in (Clerk)" below). Handlers read `req.userId`, `req.userRole`, `req.organizationId`, `req.teamId`, never `req.session.userId` (express-session now only holds `entryDomain`). Roles: `ADMIN`, `COMPANY_ADMIN`, `TEAM_MANAGER`, `USER`. Middleware: `adminOnly`, `adminAndCompanyAdmin`, `managerAndAbove`.

**Database Access:** Always use `storage` interface, never directly access PostgresStorage/MemStorage. Switch controlled by `USE_POSTGRES=true` or `NODE_ENV=production`.

**Client-Server:** All API requests use `credentials: "include"`. Native `fetch` API (not axios). TanStack React Query for server state.

**Calendar Services:** Each provider implements `initialize()`, `isAuthenticated()`, `syncEvents()`. Token refresh is automatic.

**Email:** SendGrid-only (no SMTP fallback). Templates stored in database with versioning. Variables use `{{variableName}}` syntax.

## Important Notes

1. **Dates:** Always timezone-aware. Server stores UTC, client displays in user timezone. Use `date-fns` and `date-fns-tz`.

2. **New Routes:** Add to `server/routes/` directory, not the monolithic `routes.ts`. Existing modular routes:
   - `bookingPaths.ts` - Public booking link routes
   - `stripe.ts` - Subscription and payment routes
   - `stripeProductsManager.ts` - Stripe product/price management
   - `smartSchedulerWebhook.ts` - External webhook integrations

3. **Booking Validation:** Enforces lead time, buffer times, per-day limits, timezone conversion.

4. **OAuth Callbacks:**
   - Google: `{BASE_URL}/api/integrations/google/callback`
   - Outlook: `{BASE_URL}/api/integrations/outlook/callback`

5. **Stripe:** Gracefully disabled if `STRIPE_SECRET_KEY` not set. 14-day trial period.

6. **Workflows:** Automation system with triggers (booking created, event reminder, etc.) and actions (send email, webhook, SMS). See `WorkflowTriggerType` and `WorkflowActionType` in schema.

7. **Outbound booking webhook (partner integrations):** a booking emits `appointment.created` to every active `webhook_integrations` row with a `callbackUrl`, HMAC-signed, via `emitBookingWebhook` in `server/utils/bookingWebhookService.ts`. Two things it carries are load-bearing for the receiver (Brand Voice Interview):
   - **`data.client.externalId`** — whatever the sending system put on the booking URL as `?external_id=` / `?utm_content=`. It reaches `bookings.externalId` only because that column is in the invitee whitelist in `bookingPaths.ts`; drop it from that `pick()` and every booking silently falls back to email matching.
   - **`data.host`** — on a team link this is the ROUND-ROBIN ASSIGNEE, not the link owner, which is why the emit sits after assignment rather than next to the insert.

   Emit from **every** route that creates a booking. `routes.ts` (legacy) and `bookingPaths.ts` (the one the public page uses) each have their own call; a new booking route needs its own too. Contract checks: `tsx server/tests/bookingWebhookTest.ts`.

8. **Booking-link slugs are unique per owner, not platform-wide.** `booking_links` carries a composite unique index on `(user_id, slug)`, swapped in on boot by `scopeBookingLinkSlugToOwner()` in `server/initDB.ts`. This is what lets every Brand Voice Interview advisor use the fixed slugs its setup guide requires (`pre-qualification`, `brand-voice-interview`, `discovery-blueprint`, `strategy-call`).
   - Once the owner is known, look links up with `storage.getBookingLinkBySlugForUser(userId, slug)`. `getBookingLinkBySlug(slug)` is legacy — oldest match, for bare `/booking/{slug}` URLs that name no owner.
   - Public URLs resolve the owner first via `resolveUserByPath()` in `server/utils/pathUtils.ts`: the canonical `first.last` path (segments slugified, so "Dr. Nadine Richards" is `dr-nadine.richards`), then the pre-slugify form, then a bare username; callers 307 to the canonical form. `pathUtils.ts` is the only copy of path logic — the client gets URLs from `/api/booking/:id/url`, never by rebuilding them.
   - Support finds who holds a slug and releases it from **Admin → Booking Links** (`server/routes/adminBookingLinks.ts`, audit-logged), or against production with `tsx server/scripts/inspectBookingSlug.ts <slug>` and `tsx server/scripts/releaseBookingSlug.ts <slug> --owner <id|username|email> --confirm`.
   - Checks: `tsx server/tests/bookingSlugScopeTest.ts`.

9. **Sign-in (Clerk).** Phase 1 is in place; Phase 2 (Clerk Organizations, one login across several company workspaces) is NOT started and needs the owner's approval. Plan and audit: `docs/clerk-migration-plan.md`.
   - **Server:** `clerkMiddleware` runs on `/api` only; `apiAuthGuard` then requires a signed-in, linked, active user on every `/api` path except `PUBLIC_API_PREFIXES` in `server/auth/clerkAuth.ts`. **A new public endpoint must be added to that list**; anything else is protected by default. Public booking pages and embeds never see Clerk.
   - **Linking:** `users.clerk_user_id` ↔ Clerk user; Clerk `external_id` = `users.id`. First request (or the `user.created` webhook) links by clerk id → external id → verified email, or creates the row (`server/auth/clerkUserSync.ts`). Every other table stays keyed to `users.id`; `organization_id`/`team_id` are untouched.
   - **Super-admin** is `publicMetadata.role = "super_admin"` in Clerk, read from the session token's `metadata` claim. A DB `role='admin'` without it is treated as `user`. Grant/revoke through `server/auth/clerkAdmin.ts` (the admin user editor does this).
   - **Deleting a user** soft-deletes (`users.deactivated_at`), disconnects their calendars and hides their booking pages; bookings stay.
   - **Webhook:** `POST /api/webhooks/clerk` (`server/routes/clerkWebhook.ts`), Svix-verified over the raw body with `CLERK_WEBHOOK_SIGNING_SECRET`.
   - **Calendar OAuth** (Google/Outlook/Zoom) uses HMAC-signed `state` (`server/auth/oauthState.ts`); calendar tokens are unrelated to Clerk sign-in.
   - **Client:** `client/src/lib/auth.tsx` (Clerk is mounted except on invitee pages; same-origin `/api` fetches carry a Bearer token), `requireAuth()` guards app pages in `App.tsx`. Use Clerk's components for any auth UI; no custom auth screens. Sign-in methods come from the Clerk dashboard; never hard-code them.
   - **Session token claims** (Clerk dashboard → Sessions): `email`, `metadata`, `username`, `first_name`, `last_name`, `external_id`. The server relies on them.
   - Checks: `tsx server/tests/clerkAuthTest.ts`, `tsx server/tests/clerkMigrationTest.ts`. Migrating users: `tsx server/scripts/migrateUsersToClerk.ts` (dry run; `--live` with the real secret key).

## Environment Variables

**Required:** `DATABASE_URL`, `SESSION_SECRET`, `CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`, `CLERK_WEBHOOK_SIGNING_SECRET` (production refuses to start without the first two Clerk keys)

**Clerk (optional):** `CLERK_JWT_KEY` (verify sessions locally, no network), `CLERK_AUTHORIZED_PARTIES` (extra allowed origins, comma-separated, e.g. the browser extension's `chrome-extension://<id>`), `OAUTH_STATE_SECRET` (defaults to `SESSION_SECRET`)

**Email:** `SENDGRID_API_KEY`, `FROM_EMAIL`

**OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET`, `BASE_URL`

**Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`

**Dev:** `USE_POSTGRES=true` to force PostgreSQL in development

## Key Files

- `server/auth/clerkAuth.ts` - Auth middleware (`authMiddleware`, `apiAuthGuard`, public `/api` allowlist)
- `server/routes.ts:110-127` - Role-based middleware (`roleCheck`, `adminOnly`, etc.)
- `shared/schema.ts` - Database schema with all Drizzle table definitions
- `client/src/context/UserContext.tsx` - Client auth state
- `server/utils/teamSchedulingService.ts` - Team availability calculations
- `server/utils/emailService.ts` - SendGrid integration
- `server/utils/emailTemplateManager.ts` - Email template CRUD with versioning

## Diagnostic Commands

```bash
tsx server/utils/testSendGridConnectivity.ts    # Test SendGrid API
tsx server/scripts/checkDatabaseConnection.ts    # Test PostgreSQL connection
tsx server/scripts/checkDatabaseEnv.ts           # Verify DATABASE_URL format
node server/scripts/testEnvironmentVars.js       # Check all env vars
```

## Pre-Production Hardening — Outstanding

Items intentionally deferred from the production-readiness pass. Do these before final hardened production.

### Tighten Content-Security-Policy (needs a prod-build browser test + a product decision)

**Status:** NOT done. CSP is permissive today and is only enforced in production.

**Current state:** `server/index.ts` sets `scriptSrc: ["'self'", "'unsafe-inline'", "'unsafe-eval'"]`, and CSP is disabled entirely in development (`isDev ? false`). `'unsafe-inline'` + `'unsafe-eval'` weaken XSS containment (defense-in-depth, not a live vuln).

**Why it was deferred:** tightening safely requires a real production-build browser test loop — CSP is off under `npm run dev`, so a wrong policy white-screens the app *only after deploy*.

**What tightening requires:**
1. `client/index.html` now has ONE inline `<script>` block: the service-worker registration (~line 23). Removing `'unsafe-inline'` breaks it unless it is converted to a per-request **nonce** (so `index.html` must be templated per request, not served static) or a static **hash**. The third-party chat widget that used to be the second inline block has been removed — see below.
2. **Chat widget: DECIDED, removed.** The `myagencycoach.agency` widget was deleted from `client/index.html`. Production CSP was already refusing to load its `embed.js` (see `attached_assets/Pasted--index-56-*.txt`), so it had been dead on the deployed site while still exposing an undisclosed third-party dependency. Do NOT re-add it without a supply-chain/privacy review and the matching `scriptSrc`/`connectSrc`/`imgSrc` allowlist entries.
3. `'unsafe-eval'`: the built bundle has 0 `eval(` calls so it is likely removable, but confirm no dependency uses `new Function()` first.

**Clerk sources** (`clerkCspSources()` in `server/auth/clerkAuth.ts`) are added to `script-src`/`connect-src`/`frame-src`/`worker-src`, derived from `CLERK_PUBLISHABLE_KEY` so they follow the dev→prod key swap. Verified under the production policy: Clerk sign-in, sign-out and API calls run with no Clerk violations.

**Known, pre-existing:** `client/index.html` loads the Inter font from `fonts.googleapis.com`, which `style-src` blocks in production (so production falls back to the system font). Either self-host the font or allow `https://fonts.googleapis.com` (style-src) and `https://fonts.gstatic.com` (font-src). That's a product decision; it's not related to Clerk.

**How to verify:** `npm run build` then `npm start`, load the app in a real browser with devtools open, and confirm zero CSP violations and full functionality. (Dev mode does not enforce CSP.)

**Estimated effort:** ~1 day including the browser verification loop.
