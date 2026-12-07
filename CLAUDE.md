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
tsx server/scripts/generateBootstrapSchema.ts   # Regenerate fresh-database SQL after editing shared/schema.ts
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

9. **A fresh database is built from `server/bootstrapSchema.ts`, which is generated — never hand-edit it.** On an empty database `createTables()` in `server/initDB.ts` runs that file's SQL: every table in `shared/schema.ts`, produced by the same engine as `npm run db:push`, so a new database boots fully usable with no separate push.
   - **After any change to `shared/schema.ts`, run `tsx server/scripts/generateBootstrapSchema.ts` and commit the result.** CI runs it with `--check` and fails if the file is stale.
   - It only runs when the database has no tables. An EXISTING database still gets schema changes from `npm run db:push`; the bootstrap never alters tables that are already there.
   - **Indexes are declared in `shared/schema.ts` too** (`index("idx_…").on(…)` in the table's third argument). Regenerating also rewrites `BOOTSTRAP_INDEX_STATEMENTS`, which `createIndexes()` runs on every boot — that is how an existing database, deployed without a push, gets a new index. Never add a raw `CREATE INDEX` to `initDB.ts`: `npm run db:push` DROPs any index the schema does not declare, and the table then runs on full scans until the next boot. Unique indexes are not in that boot list; each needs its own migration step, like `scopeBookingLinkSlugToOwner()`.
   - **So is every table the server creates with raw SQL.** `scheduled_reminders`, `workflow_delayed_steps` and `rate_limit_hits` are made on first use by an `ensure…()` helper in the service that owns them, not at boot. `npm run db:push` DROPs any table the schema does not declare — and unlike an index, the rows go with it (queued reminders, delayed workflow steps). Declare the table in `shared/schema.ts`, add its name to `LAZY_TABLES` in `generateBootstrapSchema.ts`, regenerate, and have the helper run `BOOTSTRAP_LAZY_TABLE_STATEMENTS.<table>` — never a hand-written `CREATE TABLE`. When declaring a table that already exists in production, match it exactly (`timestamptz` → `{ withTimezone: true }`; a Postgres-named UNIQUE → `unique("<table>_<cols>_key")`) and confirm with `npx drizzle-kit push --verbose --strict < /dev/null` that nothing touches it.
   - Do not put table SQL back into `initDB.ts`. The hand-written copy that used to live there drifted from the schema until an empty database could not boot (it altered `bookings` before creating it, and was missing columns and tables the boot sequence reads).

## Environment Variables

**Required:** `DATABASE_URL`, `SESSION_SECRET`

**Email:** `SENDGRID_API_KEY`, `FROM_EMAIL`

**OAuth:** `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET`, `BASE_URL`

**Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`

**Dev:** `USE_POSTGRES=true` to force PostgreSQL in development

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
