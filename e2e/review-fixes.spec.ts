import { test, expect, Page } from '@playwright/test';
import os from 'os';
import path from 'path';
import { TEST_USERS } from './helpers/auth';

/**
 * Browser checks for the December 2026 functional review fixes that can only
 * be seen in a browser: layout, navigation and what each screen says.
 *
 * Needs the dev server (npm run dev) with the seeded demo accounts.
 * The pure and API-level checks are in server/tests/.
 */

/**
 * One sign-in for the whole file, kept in a storage-state file that every
 * test's page starts from. (Signing in per test trips the login rate limit.)
 */
const SESSION_FILE = path.join(os.tmpdir(), `review-fixes-session-${process.pid}.json`);

/** A booking link to edit, created through the API so the test owns its data. */
async function createBookingLink(page: Page, overrides: Record<string, unknown> = {}) {
  const slug = `review-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const response = await page.request.post('/api/booking', {
    data: {
      slug, title: `Review ${slug}`, duration: 30, meetingType: 'in-person', location: 'Head office',
      availability: { window: 30, days: ['1', '2', '3', '4', '5'], hours: { start: '09:00', end: '17:00' } },
      ...overrides,
    },
  });
  return { response, slug };
}

test.describe('review fixes', () => {
  // The width the review was done at.
  test.use({ viewport: { width: 1219, height: 900 } });

  test.use({ storageState: SESSION_FILE });

  test.beforeAll(async ({ playwright, baseURL }) => {
    const { username, password } = TEST_USERS.admin;
    // Starts empty on purpose: the file this suite reads does not exist yet.
    const api = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
    const response = await api.post('/api/login', { data: { username, password } });
    expect(response.ok(), `sign in as ${username} (HTTP ${response.status()})`).toBeTruthy();
    await api.storageState({ path: SESSION_FILE });
    await api.dispose();
  });

  test('Edit Booking Link dialog has no horizontal scroll at 1219px, tablet and phone widths', async ({ page }) => {
    const { response } = await createBookingLink(page);
    const link = await response.json();

    for (const width of [1219, 1024, 768, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto(`/booking?edit=${link.id}`);
      const dialog = page.getByTestId('booking-link-dialog');
      await expect(dialog.getByText('Edit Booking Link')).toBeVisible();
      // The embed code at the bottom is the widest content; wait for it.
      await expect(dialog.getByText(/embed/i).first()).toBeVisible();

      const { scrollWidth, clientWidth, past } = await dialog.evaluate(el => {
        const right = el.getBoundingClientRect().right;
        const past = [...el.querySelectorAll('label, input, button, select, textarea')]
          .filter(n => (n as HTMLElement).offsetParent !== null && n.getBoundingClientRect().right > right + 1).length;
        return { scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, past };
      });
      expect(scrollWidth, `no horizontal scroll at ${width}px`).toBeLessThanOrEqual(clientWidth);
      expect(past, `no field past the dialog's edge at ${width}px`).toBe(0);
    }

    await page.request.delete(`/api/booking/${link.id}`);
  });

  test('an in-person booking link needs a location', async ({ page }) => {
    const refused = await createBookingLink(page, { location: '' });
    expect(refused.response.status()).toBe(400);
    expect((await refused.response.json()).message).toBe('Enter a location for in-person meetings.');

    await page.goto('/booking?create=true');
    const dialog = page.getByTestId('booking-link-dialog');
    const slug = `needs-location-${Date.now()}`;
    await dialog.getByLabel('Booking Title').fill('Needs a location');
    await dialog.getByPlaceholder('my-meeting').or(dialog.locator('input[name="slug"]')).first().fill(slug);
    await dialog.getByRole('button', { name: /^(create|save)/i }).last().click();
    await expect(dialog.getByText('Enter a location for in-person meetings.')).toBeVisible();

    await dialog.getByPlaceholder('Where the meeting takes place').fill('12 Main St');
    await dialog.getByRole('button', { name: /^(create|save)/i }).last().click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText('Needs a location')).toBeVisible();

    const links = await (await page.request.get('/api/booking')).json();
    const created = links.find((l: any) => l.slug === slug);
    expect(created?.location).toBe('12 Main St');
    await page.request.delete(`/api/booking/${created.id}`);
  });

  test('"/" and the navigation lead to one Booking Links screen', async ({ page }) => {
    await page.goto('/');
    await expect(page).toHaveURL(/\/booking$/);
    await expect(page.getByRole('heading', { name: 'Booking Links', level: 1 })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Booking Links' }).first()).toHaveAttribute('href', '/booking');
    await expect(page.getByRole('link', { name: 'Scheduling', exact: true })).toHaveCount(0);
    await expect(page.getByText(/event types?/i)).toHaveCount(0);
  });

  test('reminder preview reads "start in 15 minutes"', async ({ page }) => {
    await page.goto('/settings');
    const preview = page.getByText(/is scheduled to start/);
    await expect(preview).toBeVisible();
    await expect(preview).toContainText(/scheduled to start (in \d+ (minute|hour|day)s?( \d+ minutes?)?|now)\.$/);
    await expect(page.getByText(/minutes before\./)).toHaveCount(0);
  });

  test('Settings > Notifications holds preferences; the email tester is under Admin', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Notifications' }).click();
    await expect(page.getByTestId('notification-preferences')).toBeVisible();
    await expect(page.getByLabel('Email notifications')).toBeVisible();
    await expect(page.getByText('Email Service Tester')).toHaveCount(0);

    await page.goto('/admin/email');
    await expect(page.getByText('Email Service Tester')).toBeVisible();
  });

  test('Settings > Webhooks is not worded for one partner product', async ({ page }) => {
    await page.goto('/settings');
    await page.getByRole('tab', { name: 'Webhooks' }).click();
    await expect(page.getByText('How to connect another app')).toBeVisible();
    await expect(page.getByText(/Brand Voice Interview/i)).toHaveCount(0);
  });

  test('Settings > Out of Office finishes loading', async ({ page }) => {
    await page.goto('/settings');
    const answered = page.waitForResponse(r => r.url().endsWith('/api/out-of-office') && r.request().method() === 'GET');
    await page.getByRole('tab', { name: 'Out of Office' }).click();
    expect((await answered).status()).toBe(200);
    await expect(page.getByText('Loading...')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /add/i }).first()).toBeVisible();
  });

  test('Admin shows real team, user and member counts', async ({ page }) => {
    const counts = await (await page.request.get('/api/admin/counts')).json();
    const [orgId, org] = Object.entries<any>(counts.organizations).find(([, c]) => c.users > 0) ?? [];
    expect(orgId, 'the seed data has an organization with users').toBeTruthy();

    await page.goto('/admin/organizations');
    await expect(page.getByTestId(`org-${orgId}-users`)).toHaveText(String(org.users));
    await expect(page.getByTestId(`org-${orgId}-teams`)).toHaveText(String(org.teams));

    const [teamId, team] = Object.entries<any>(counts.teams).find(([, c]) => c.members > 0) ?? [];
    if (teamId) {
      await page.goto('/admin/teams');
      await expect(page.getByTestId(`team-${teamId}-members`)).toHaveText(String(team.members));
    }
  });

  test('Admin > Enterprise works for an admin and says which organization it manages', async ({ page }) => {
    await page.goto('/admin/enterprise');
    await expect(page.getByTestId('enterprise-organization')).toBeVisible();
    const picker = page.getByTestId('enterprise-organization-picker');
    if (await page.getByTestId('enterprise-choose-organization').isVisible().catch(() => false)) {
      await picker.click();
      await page.getByRole('option').first().click();
    }
    await expect(page.getByTestId('domain-controls')).toBeVisible();
    await expect(page.getByTestId('data-retention')).toBeVisible();
    await expect(page.getByTestId('error-state')).toHaveCount(0);
  });
});

/**
 * Found while checking the non-admin roles: a company admin or team manager
 * who opened their dashboard directly (a bookmark, a refresh) was sent to the
 * home screen, because the page decided "not allowed" before the session had
 * loaded.
 */
for (const { who, path: dashboardPath, heading } of [
  { who: 'companyAdmin' as const, path: '/organization', heading: /organization/i },
  { who: 'teamManager' as const, path: '/team', heading: /team/i },
]) {
  test.describe(`${who} dashboard deep link`, () => {
    const sessionFile = path.join(os.tmpdir(), `review-fixes-${who}-${process.pid}.json`);
    test.use({ storageState: sessionFile });

    test.beforeAll(async ({ playwright, baseURL }) => {
      const { username, password } = TEST_USERS[who];
      const api = await playwright.request.newContext({ baseURL, storageState: { cookies: [], origins: [] } });
      const response = await api.post('/api/login', { data: { username, password } });
      expect(response.ok(), `sign in as ${username} (HTTP ${response.status()})`).toBeTruthy();
      await api.storageState({ path: sessionFile });
      await api.dispose();
    });

    test(`opening ${dashboardPath} directly stays on ${dashboardPath}`, async ({ page }) => {
      await page.goto(dashboardPath);
      await expect(page.getByRole('heading', { name: heading }).first()).toBeVisible();
      // Give a wrong redirect time to happen before checking where we are.
      await page.waitForLoadState('networkidle');
      expect(new URL(page.url()).pathname).toBe(dashboardPath);
    });
  });
}
