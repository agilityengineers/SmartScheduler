# Clerk migration: audit and plan

_Smart-Scheduler.ai · Clerk application "Smart Scheduler" · development instance `above-llama-3267.clerk.accounts.dev`_

This is the Step 1 audit, updated for the two-phase brief: **Phase 1** covers sign-up, sign-in, route protection, user sync and migration. **Phase 2** covers Organizations and doesn't start until it's approved.

---

## 1. Current stack

| Layer | What we run | Official Clerk SDK |
|---|---|---|
| Frontend | React 18 single-page app built with Vite, `wouter` router, TanStack Query, shadcn/Radix UI | `@clerk/react` v6 (the current name for the old `@clerk/clerk-react`) |
| Backend | Express 4 on Node 20, TypeScript via `tsx`/esbuild | `@clerk/express` v2 (`clerkMiddleware`, `getAuth`), webhooks via `@clerk/backend/webhooks` |
| Database | PostgreSQL through Drizzle ORM (in-memory storage in local dev) | n/a |
| Browser extension | Chrome MV3, in `browser-extension/` | `@clerk/chrome-extension` |
| End-to-end tests | Playwright | `@clerk/testing` |
| Hosting | Replit (`smart-scheduler.ai`) | n/a |

## 2. How sign-in works today

- **Username and password only.** There's no social sign-in. Passwords are bcrypt hashes in `users.password`.
- **Login** (`POST /api/login`, `server/routes.ts:1498`) checks the hash. It refuses unverified emails and puts `userId`, `username` and `userRole` into an `express-session` cookie.
- **Sessions** are stored in the Postgres `session` table and last 30 days.
- **The app runs its own account flows:** register (`:915`), email verification (`:1366`), password reset (`:1733` to `:2018`), forced password change on first login, and logout (`:1638`).
- **Four other ways in also create a session:**
  - admin-issued **auto-login links** (`server/routes/autoLogin.ts`)
  - **invitation acceptance** (`server/routes/invitations.ts`)
  - **SCIM provisioning** (`server/routes/scimProvisioning.ts`, which creates users with a bearer token)
  - the **Chrome extension**, which calls `/api/login` with cookies

## 3. Where users and sessions live

- **`users` table:** numeric `id`, unique `username` and `email`, `password`, a global `role`, one `organization_id` and one `team_id`.
- **`organizations` table** (called "companies" in the code), and **`teams`**, each belonging to one organization.
- **`session` table**, used by `connect-pg-simple`.
- **Roles are global**, not per company: `admin` (super-admin), `company_admin`, `team_manager`, `user`.

## 4. Every place the code checks who the current user is

Think of `authMiddleware` (`server/routes.ts:93`) as the front desk. It reads `req.session.userId`, loads the user, and issues every request a badge: `req.userId`, `req.userRole`, `req.organizationId` and `req.teamId`.

- **Readers of the badge:** `req.userId` (242 places), `req.userRole` (113), `req.organizationId` (76) and `req.teamId` (40).
- **How it's applied:**
  - 106 routes in `routes.ts` add it themselves
  - 56 are covered by prefix mounts (`routes.ts:2116-2124`)
  - 21 modular routers are mounted with it (`routes.ts:8379-8417`)
- **Code that skips the badge and reads the session directly:** `domainControl.ts`, `dataRetention.ts`, `auditLog.ts`, `routingForms.ts`, `/api/auth-status`, and the calendar OAuth callback guard (`routes.ts:2097`).
- **Code that writes the session:** login, auto-login and invitation acceptance.
- **Client:** `client/src/context/UserContext.tsx` calls `/api/users/current`. There's no central route guard; each page redirects to `/login` itself.
- **Intentionally public:** `/api/public/*` (booking pages, polls, routing forms), health checks, `/api/webhooks/*` (HMAC-signed), and `/api/scim` (bearer token).

## 5. Security findings from the audit

- **⚠️ `/api/stripe/*` has no authentication** (`routes.ts:8381`). Anyone can cancel or reactivate any subscription, change its quantity, overwrite a Stripe customer ID, or read billing data, using sequential IDs. A separate task to fix this was queued. Phase 1's protect-everything-by-default rule also closes it.
- **`POST /api/sync` has no auth.** It's low impact, but should still be protected.
- **The calendar OAuth `state` is unsigned and not tied to the user** who started the connection. Phase 1 signs it.

## 6. Phase 1 plan: sign-in, protection, user sync, migration

The idea: **replace the front desk, not the rooms.** `authMiddleware` keeps issuing the same badge, but gets the identity from Clerk's session instead of our cookie. The 400-plus places that read the badge don't change.

### How records are keyed to the Clerk user ID

- `users` gets a unique `clerk_user_id` column. Clerk's `external_id` holds our `users.id`. That gives an exact one-to-one link, readable in both directions.
- Every other record (bookings, event types, calendar connections, workflows and so on) keeps pointing at `users.id`. Since `users.id` maps one-to-one to the Clerk user ID, every record can be reached from the Clerk ID without rewriting a single foreign key.
- **Not rewriting those links is deliberate.** Re-keying calendar tokens and bookings is the riskiest thing we could do, and it buys nothing that the mapping doesn't already give us.
- **`users.organization_id`, `users.team_id`, `teams` and `organizations` stay as they are.** Phase 2 builds on them.

### The steps

1. **Clerk dashboard** (done; see section 8).
2. **Schema** (additive only): `users.clerk_user_id` (unique, nullable until migration), `users.deactivated_at`, and `users.password` made nullable for people who sign up through Clerk.
3. **Server:**
   - `clerkMiddleware()` runs globally.
   - Every `/api` route requires a Clerk session, except an explicit public allowlist.
   - `authMiddleware` maps the Clerk user to our user and keeps `req.organizationId` and `req.teamId` from the user row, exactly as today.
   - The super-admin role comes from Clerk `publicMetadata.role`, which users can't edit. It's carried in the session token and enforced on the server.
   - The legacy password, registration, verification and reset routes return 410 Gone.
4. **Webhook** at `POST /api/webhooks/clerk`:
   - Signatures are verified over the raw request body.
   - Events are idempotent, so duplicate deliveries are safe.
   - `user.created` links an existing user by verified email, or creates a new one.
   - `user.updated` syncs name, email and photo.
   - `user.deleted` soft-deactivates the account (details in section 8).
   - Organization and membership events are logged and acknowledged only, until Phase 2.
5. **Client:**
   - `<ClerkProvider>` wraps the app, with `<SignIn>` at `/sign-in`, `<SignUp>` at `/sign-up`, and `<UserProfile>` on the Profile page (two-factor and passkeys are managed there). `<UserButton>` handles sign-out.
   - Old routes `/login` and `/register` redirect to the new ones.
   - One route guard covers the app; booking, poll, routing-form, legal and help pages stay public.
   - **No organization switcher in Phase 1.**
6. **Calendar connections:** the Google, Outlook and Zoom OAuth `state` becomes an HMAC-signed, short-lived value carrying our user ID. The callback then knows who is connecting without relying on a sign-in cookie that might have expired during the provider's consent screen. Stored tokens are not touched.
7. **Migration script** (`server/scripts/migrateUsersToClerk.ts`):
   - It's a dry run by default, safe to re-run, and writes a CSV report of anything that failed.
   - It matches users by lowercase email and imports bcrypt hashes, so everyone keeps their password.
   - It sets `external_id` and writes `clerk_user_id` back.
   - It copies the super-admin role into `publicMetadata`.
   - Companies and teams aren't sent to Clerk in Phase 1.
8. **Other ways in:**
   - Admin auto-login links become Clerk sign-in tokens.
   - Invitation acceptance creates the account through Clerk.
   - SCIM creates users through Clerk.
   - The extension authenticates with a Clerk session token in an `Authorization: Bearer` header.

## 7. Phase 2 preview (Organizations): preliminary answers

These answers are based on the code today. I'll confirm them before asking for Phase 2 approval.

**How does the app separate companies today?**
It uses a company ID on records, and only one per person. `users.organization_id` puts each person in exactly one company, and `teams.organization_id` places teams inside one. Billing, appointments, webhooks, audit logs, domain controls, retention policies, SCIM configs and custom booking domains carry `organization_id`. Event types (`booking_links`), bookings, calendar connections, availability and workflows carry only a user ID; their company is implied by the owner's single `organization_id`. A person who works with two companies needs two logins, and since emails must be unique, that means two different email addresses.

**What has to change to scope event types, bookings, calendar connections and booking URLs to a company?**
- **Memberships:** a new membership table, so one person can belong to many companies with a role in each.
- **Event types:** an `organization_id` column on `booking_links`, plus availability, date overrides, workflows, routing forms, polls and out-of-office, where null means the personal account. Every list and create query then filters by the active company.
- **Bookings:** they follow their event type, so they need no new column.
- **Calendar connections:** I recommend they stay per person, shared across all of that person's companies, so busy-time checks see every calendar.
- **Booking URLs:** slugs are unique per owner today (`(user_id, slug)`). Brand Voice Interview advisors use fixed slugs (`pre-qualification`, `brand-voice-interview` and so on), so an advisor active in two companies with the same slug would collide. There are two options:
  - **(a) Keep slugs unique per person across all companies.** No URL changes, but one person can't reuse a slug in a second company.
  - **(b) Add a company segment to the URL**, such as `/{company}/{first.last}/{slug}`. This is more flexible, but every published link needs a permanent redirect. It touches `pathUtils.ts` and the Brand Voice Interview setup guide.
- **Billing:** Stripe subscriptions already attach to an organization, so they map cleanly onto Clerk Organizations.

**How do people with several logins (one per company) get merged?**
1. **Detect candidates.** List users with the same name, or whose email domains match known companies. Reliable automatic detection isn't possible, so the merge should be confirmed by the person.
2. **Prove ownership of both accounts.** The person signs in to their main account and adds the second email address. Clerk verifies it with a code.
3. **Move the data.** In one database transaction:
   - Move the secondary account's event types, workflows, availability and calendar connections to the main account, tagged with the secondary account's company.
   - Rename any slugs that collide and add redirects.
   - Leave a redirect from the old public path.
   - Mark the secondary row as merged; it's never hard-deleted.
4. **Update Clerk.** Add the main Clerk user to the second company's Organization and delete the secondary Clerk user.
5. **Fallback.** Support staff can run the same merge from an admin tool for people who can't do it themselves.

**Rough effort and risk:** about 6 to 10 working days.
- **Highest risk:** data leaking between companies if any of about 240 user-ID queries misses its company filter. That needs a scoping helper and a test that tries cross-company access on every route.
- **Next:** booking URL changes (option b) and Brand Voice Interview links.
- **Then:** team round-robin across companies, and the merge itself, which is irreversible once the secondary Clerk user is deleted. The merge needs a dry-run report and a verified backup.

## 8. Already built: flags for user records and calendar connections

**Changed in the Clerk development instance** (dashboard only; no app data touched):
- **Organizations:** "force organization selection" is now **off**, which Phase 1 needs, or every new user would be pushed to create a workspace. The member cap went from 5 to unlimited. Organizations stay enabled in Clerk, but the app shows no workspace UI until Phase 2.
- **Two-factor:** authenticator app and backup codes are on.
- **Passkeys:** on, including passkey sign-in.
- **Branding:** "Secured by Clerk" is hidden.
- **Paths:** `/sign-in`, `/sign-up`, and `/` as the home page.
- **Session token:** now includes `metadata` (the user's public metadata) and `email`, so the server can check super-admin without an extra call to Clerk.

**Changed in the code so far:** `@clerk/express`, `@clerk/react` and the dev-only `@clerk/testing` were added to `package.json`. **No code touching user records or calendar connections exists yet.**

**What Phase 1 will do to existing user records:**
- **Schema:** additive columns only (`clerk_user_id`, `deactivated_at`), and `password` made nullable. No existing value changes.
- **Migration script:** writes `clerk_user_id` only. Our stored password hashes stay in place until production cutover is confirmed.
- **Webhook `user.updated`:** keeps `email`, `first_name`, `last_name` and `profile_picture` in sync from Clerk, which becomes the source of truth for them.
- **Webhook `user.deleted`:** sets `deactivated_at`, deactivates the person's booking links, and **disconnects their calendar connections, erasing the stored Google/Microsoft/Zoom tokens.** We shouldn't keep using a deleted person's calendar access, but erased tokens can't be restored. If the person comes back, they reconnect their calendars. Bookings and the user row are kept.

**What Phase 1 will do to calendar connections:** only the connect flow changes (the signed OAuth `state`). Stored tokens, refresh logic, the sync job and the `calendar_integrations` rows are untouched, apart from the deletion case above.

## 9. Needed from you

- **The development secret key.** It's entered through a secure form. The value never appears in chat or in the repository; it's saved on this cloud environment and injected into requests to `api.clerk.com`.
- **Later, for production:** the Replit secrets `CLERK_PUBLISHABLE_KEY`, `VITE_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY` and `CLERK_WEBHOOK_SIGNING_SECRET`, plus the webhook endpoint in the Clerk dashboard. Exact values come with Step 3.
