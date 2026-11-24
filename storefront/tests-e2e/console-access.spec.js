// QA 3.7 — a storefront customer who signs in to the admin/seller console
// must get a clear "no access" screen (with Log out and a storefront link),
// not an empty console shell, and must never see admin or seller data.
// The console has no Playwright setup of its own, so this spec drives the
// console dev server directly (http://localhost:5175, the guide's §1.1);
// it is skipped when that server isn't running.
import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';

const CONSOLE = 'http://localhost:5175';
const seed = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '.seed-output.json'), 'utf8'));

test('a customer signing in to the console sees a clear no-access message, not admin/seller data', async ({ page, request }) => {
  const up = await request.get(CONSOLE).then((r) => r.ok()).catch(() => false);
  test.skip(!up, 'console dev server is not running on :5175');

  await page.goto(`${CONSOLE}/login`);
  await page.evaluate((token) => { localStorage.setItem('consoleAccessToken', token); localStorage.setItem('consoleLanguage', 'en'); }, seed.accessToken);
  await page.goto(`${CONSOLE}/admin`);

  await expect(page.getByRole('alert')).toContainText("This account can't use the Apexora console");
  await expect(page.getByRole('button', { name: 'Log out' })).toBeVisible();
  await expect(page.getByRole('link', { name: /Apexora store/ })).toBeVisible();
  // No admin or seller navigation/data rendered.
  await expect(page.locator('a[href="/admin/sellers"], a[href="/seller/products"]')).toHaveCount(0);

  await page.goto(`${CONSOLE}/seller`);
  await expect(page.getByRole('alert')).toContainText("This account can't use the Apexora console");

  await page.getByRole('button', { name: 'Log out' }).click();
  await expect(page).toHaveURL(/\/login$/);
});
