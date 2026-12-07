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
npm run test:server      # In-memory suites, no database needed
DATABASE_URL=postgres://.../some_test_db npm run test:server:db   # Postgres-backed (database name must contain "test")
tsx server/tests/<test-file>.ts

# Browser checks for the Dec 2026 review fixes (needs `npm run dev` + demo accounts)
npx playwright test e2e/review-fixes.spec.ts --project=chromium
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

**Authentication:** Session-based (not JWT). User ID in `req.session.userId`. Roles: `ADMIN`, `COMPANY_ADMIN`, `TEAM_MANAGER`, `USER`. Middleware: `adminOnly`, `adminAndCompanyAdmin`, `managerAndAbove`.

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

9. **Schema changes need no hand-written ALTER.** `server/schemaGuard.ts` runs on boot, compares the live database with `shared/schema.ts`, and applies anything purely additive (CREATE TABLE / ADD COLUMN). Anything else is drift, and in production drift stops the boot — that is deliberate, so a deploy ahead of its database fails at startup instead of serving 500s (`SCHEMA_DRIFT_ACTION=warn` downgrades it to a log line). It never drops, renames or retypes.

10. **Busy time comes from `getBusyForUsers()`** in `server/utils/calendarBusyService.ts`, which reads connected Google calendars live for the window asked for and adds locally stored events. Availability and the final conflict check on booking both use it; do not go back to reading the local `events` mirror alone (that is how double-bookings happened when sync had silently stopped). Team links tally round-robin load from `storage.getBookingLinksByTeamId()`.

11. **Dates on the Meetings calendar** go through `client/src/lib/calendarRange.ts` (calendar days in a named timezone, never the browser clock), and a user's timezone through `resolveUserTimeZone()` (Settings wins over the account row).

12. **A failed request is not an empty result.** Pages decide what to show with `loadState()` (`client/src/lib/loadState.ts`) and render `<ErrorState>` with a retry on failure; empty states are for successful empty responses only. Server 500s return a generic message plus a request ID (`server/middleware/errorResponses.ts`) — never raw database text.

13. **Organization-scoped admin routes** (domain controls, custom booking domains, data retention, SCIM config) get their organization from `organizationScopeFor(req)` in `server/utils/organizationScope.ts`: a company admin is held to their own organization; a platform admin names one with `?organizationId=`.

14. **Booking-link rules shared by client and server** live in `shared/bookingLinkRules.ts` (an in-person link needs a location). "Booking Links" at `/booking` is the one screen and the one term; `/` redirects there when signed in.

## Environment Variables

**Required:** `DATABASE_URL`, `SESSION_SECRET`

**Email:** `SENDGRID_API_KEY`, `FROM_EMAIL`

**OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET`, `BASE_URL`

**Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`

**Dev:** `USE_POSTGRES=true` to force PostgreSQL in development

**Optional switches:** `SCHEMA_DRIFT_ACTION=warn` (boot despite schema drift), `AVAILABILITY_REQUIRE_CALENDAR=true` (offer no slots and refuse bookings when a connected calendar cannot be read, instead of falling back to stored events), `AUTO_LOGIN_MAX_DAYS` (maximum lifetime of an auto-login link, default 30), `KEEP_SEED_ACCOUNTS=true` (do not disable the example.com seed accounts on a production boot)

## Key Files

- `server/routes.ts:67-108` - Auth middleware (`authMiddleware`)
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

**How to verify:** `npm run build` then `npm start`, load the app in a real browser with devtools open, and confirm zero CSP violations and full functionality. (Dev mode does not enforce CSP.)

**Estimated effort:** ~1 day including the browser verification loop.
