// QA 13.3 — when the POS session is no longer valid, Inventory sends the
// admin to the login page, and the login page itself must say why (a toast
// was lost in the full-page redirect). The POS frontend has no Playwright
// setup of its own, so this drives its dev server directly
// (http://localhost:5173 → POS API :5001, dev database only); it is skipped
// when either isn't running.
import { test, expect } from '@playwright/test';

const POS = 'http://localhost:5173';
const POS_API = 'http://localhost:5001/api';

test('an expired POS session lands on the login page with "Your session expired" shown', async ({ page, request }) => {
  const up = await request.get(POS).then((r) => r.ok()).catch(() => false);
  const login = up ? await request.post(`${POS_API}/auth/login`, { data: { email: 'dev.admin@mas.test', password: 'DevAdmin123!' } }).catch(() => null) : null;
  test.skip(!up || !login || !login.ok(), 'POS frontend (:5173) or POS API (:5001, seeded dev admin) not available');
  const user = await login.json();

  // Signed-in admin whose token is gone (what an expired/rejected token
  // looks like to the products API, which also serves anonymous users).
  await page.goto(`${POS}/login`);
  await page.evaluate((u) => { localStorage.setItem('posUser', JSON.stringify({ ...u, token: undefined })); }, user);
  await page.goto(`${POS}/inventory`);

  await expect(page).toHaveURL(/\/login\?reason=expired$/);
  await expect(page.getByRole('alert')).toHaveText('Your session expired. Please log in again.');

  // A normal visit to the login page shows no such message.
  await page.goto(`${POS}/login`);
  await expect(page.getByText('Your session expired. Please log in again.')).toHaveCount(0);
});
