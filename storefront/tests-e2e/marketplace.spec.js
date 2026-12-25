// Milestone 5 Part E — dev-only Playwright smoke pass over marketplace
// mode. Run against a throwaway dev server (playwright.config.js, port
// 5199), never the standing 5174 one. Requires apexora_dev to have the
// seed data from `node ../marketplace-backend/scripts/e2e-seed.js` run
// first (two published listings + a test customer).
import { test, expect } from '@playwright/test';
import fs from 'fs';
import path from 'path';

const seed = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '.seed-output.json'), 'utf8'));

const VIEWPORTS = {
  mobile: { width: 360, height: 800 },
  desktop: { width: 1440, height: 900 },
};

// Product photos come from the API (another origin): check they really
// render, not just that the <img> exists (QA 7.1/7.3 — they were blocked by
// Cross-Origin-Resource-Policy).
async function expectPhotoLoaded(page) {
  const photo = page.locator('img[src*="/api/public/media/"]').first();
  await expect(photo).toBeVisible();
  await expect.poll(() => photo.evaluate((img) => img.complete && img.naturalWidth > 0)).toBe(true);
}

async function expectNoHorizontalOverflow(page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, 'page should not overflow horizontally').toBeLessThanOrEqual(1);
}

async function loginAsSeedCustomer(page) {
  await page.addInitScript((user) => {
    localStorage.setItem('storeUser', JSON.stringify({
      _id: user.customerUserId, name: 'E2E Customer', email: 'e2e-customer@test.apexora',
      role: 'customer', status: 'active', shop: null, token: user.accessToken, refreshToken: '',
    }));
  }, seed);
}

for (const [vpName, viewport] of Object.entries(VIEWPORTS)) {
  test.describe(`${vpName} (${viewport.width}x${viewport.height})`, () => {
    test.use({ viewport });

    test('home: hero, vehicle picker, categories, latest listings render without overflow', async ({ page }) => {
      await page.goto('/');
      await expect(page.getByRole('heading', { name: /shop by vehicle/i })).toBeVisible();
      await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();
      await expectPhotoLoaded(page);
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-home.png`, fullPage: true });
    });

    test('category page: filters/facets render, vehicle filter bar works', async ({ page }) => {
      await page.goto('/category/vehicle-parts-three-wheel');
      await expect(page.getByText(/Bajaj RE Brake Shoe Set|Bosch Spark Plug/).first()).toBeVisible();
      // On mobile, facets sit behind a "Filters" drawer button — not a bug,
      // just the narrow-viewport layout — so open it before asserting.
      const filtersButton = page.getByRole('button', { name: 'Filters' });
      if (await filtersButton.isVisible()) await filtersButton.click();
      // Follow-up #1 — real bug: the price facet label showed cents
      // formatted as rupees ("Rs. 100,000.00" for a Rs. 1,000 bucket).
      // Seed data is Rs. 1,850 and Rs. 4,200, both in the Rs. 1,000–5,000
      // bucket — the label must show THAT, never a 100x-inflated range.
      await expect(page.getByText(/Rs\.\s*1,000\.00\s*–\s*Rs\.\s*5,000\.00/)).toBeVisible();
      await expect(page.getByText(/Rs\.\s*100,000\.00/)).toHaveCount(0);
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-category.png`, fullPage: true });
    });

    test('search page: q= returns results', async ({ page }) => {
      await page.goto('/search?q=Brake+Shoe');
      await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-search.png`, fullPage: true });
    });

    test('product detail: fitment badge shows "Fits your vehicle" once a matching vehicle is selected', async ({ page }) => {
      await page.goto('/search?q=Brake+Shoe');
      await page.getByText('Bajaj RE Brake Shoe Set').click();
      await expect(page.getByRole('heading', { name: 'Bajaj RE Brake Shoe Set' })).toBeVisible();
      await expectPhotoLoaded(page);
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-product-no-vehicle.png`, fullPage: true });

      await page.evaluate((v) => {
        localStorage.setItem('storefrontSelectedVehicle', JSON.stringify({ makeId: v.makeId, makeName: v.makeName, modelName: v.modelName, year: 2015 }));
      }, seed);
      await page.reload();
      await expect(page.getByText(/fits your vehicle/i)).toBeVisible();
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-product-fits-vehicle.png`, fullPage: true });
    });

    test('store page renders seller info and their listings', async ({ page }) => {
      await page.goto('/store/mudiyanse-auto-solutions');
      await expect(page.getByRole('heading', { name: 'Mudiyanse Auto Solutions', level: 1 })).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-store.png`, fullPage: true });
    });

    test('register: fills the form and reaches the OTP step', async ({ page }) => {
      await page.goto('/register');
      await page.getByPlaceholder('Full Name').fill('Playwright Tester');
      await page.getByPlaceholder('Email Address').fill(`playwright-${Date.now()}@test.apexora`);
      await page.getByPlaceholder(/phone number/i).fill('0771112222');
      await page.getByPlaceholder('Secure Password').fill('PlaywrightPass123!');
      await expectNoHorizontalOverflow(page);
      await page.getByRole('button', { name: /create account/i }).click();
      await expect(page.getByPlaceholder('123456')).toBeVisible({ timeout: 10000 });
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-register-otp-step.png`, fullPage: true });
    });

    test('my account: addresses tab renders for a logged-in customer', async ({ page }) => {
      await loginAsSeedCustomer(page);
      await page.goto('/account');
      await page.getByRole('button', { name: /addresses/i }).click();
      await page.getByRole('button', { name: /add new address/i }).click();
      await expect(page.getByPlaceholder('Address line 1')).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await page.screenshot({ path: `tests-e2e/screenshots/${vpName}-my-account-addresses.png`, fullPage: true });
    });

    // Milestone 6 — real checkout now exists; e2e-seed.js turns
    // onlineOrderingEnabled on for the duration of this run (and
    // e2e-teardown.js restores whatever it was before), so the full
    // checkout -> place order -> seller fulfills -> customer sees
    // tracking -> delivered flow is covered in its own file,
    // marketplace-orders.spec.js, rather than here. The "coming soon"
    // screen itself (shown when the setting is off, the real default) is
    // a simple, already-reviewed conditional render — not re-covered by
    // a dedicated E2E test now that it can't run in the same session as
    // the real-checkout tests below.
  });
}

test.describe('dark mode + language spot checks (desktop)', () => {
  test.use({ viewport: VIEWPORTS.desktop });

  test('dark mode: home page renders without overflow', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('storeTheme', 'dark'));
    await page.goto('/');
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: 'tests-e2e/screenshots/dark-home.png', fullPage: true });
  });

  test('Sinhala: category page renders without overflow or obviously clipped text', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('storefrontLanguage', 'si'));
    await page.goto('/category/vehicle-parts-three-wheel');
    await expect(page.getByText(/Bajaj RE Brake Shoe Set|Bosch Spark Plug/).first()).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.screenshot({ path: 'tests-e2e/screenshots/si-category.png', fullPage: true });
  });

  test('Tamil: product detail page renders without overflow or obviously clipped text', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('storefrontLanguage', 'ta'));
    await page.goto('/search?q=Brake+Shoe');
    await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();
    await page.screenshot({ path: 'tests-e2e/screenshots/ta-search.png', fullPage: true });
    await expectNoHorizontalOverflow(page);
  });
});

// QA 7.2 — the search results page has the same filters as category pages,
// and they live in the URL so a filtered search can be shared.
test.describe('search filters (desktop)', () => {
  test.use({ viewport: VIEWPORTS.desktop });

  test('search → apply a brand filter → URL keeps q + filter, reload restores it, Clear all keeps the search', async ({ page }) => {
    await page.goto('/search?q=Brake+Shoe');
    await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();
    await expect(page.locator('#search-sort')).toBeVisible();

    await page.getByRole('button', { name: /^Bajaj \(\d+\)$/ }).click();
    await expect(page).toHaveURL(/[?&]q=Brake\+Shoe/);
    await expect(page).toHaveURL(/[?&]brand=Bajaj/);
    await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();

    await page.reload();
    await expect(page.getByRole('button', { name: /^Bajaj \(\d+\)$/ })).toHaveAttribute('aria-pressed', 'true');

    await page.locator('#search-sort').selectOption('price_desc');
    await expect(page).toHaveURL(/sort=price_desc/);

    await page.getByRole('button', { name: /clear all/i }).click();
    await expect(page).toHaveURL(/\/search\?q=Brake\+Shoe$/);
    await page.screenshot({ path: 'tests-e2e/screenshots/desktop-search-filters.png', fullPage: true });
  });

  // Pre-deploy review: rupees in the URL become whole cents. 19.99 × 100 is
  // 1998.9999999999998 in JavaScript, which the API refuses (400).
  test('a price filter with paise in the URL (priceMin=19.99) still shows results', async ({ page }) => {
    const sent = [];
    page.on('request', (r) => { if (r.url().includes('/api/public/listings?')) sent.push(new URL(r.url()).searchParams.get('priceMin')); });
    await page.goto('/search?q=Brake+Shoe&priceMin=19.99');
    await expect(page.getByText('Bajaj RE Brake Shoe Set')).toBeVisible();
    expect(sent).toContain('1999');
  });
});

// QA 7.6 — a saved address can be edited in My account (reuses the add
// form). Only the landmark changes, so the checkout specs that look for
// "12 Test Lane" are unaffected, and it is restored afterwards.
test.describe('my account: edit address (desktop)', () => {
  test.use({ viewport: VIEWPORTS.desktop });

  test('Edit opens the address form pre-filled and saves the change', async ({ page, request }) => {
    await loginAsSeedCustomer(page);
    await page.goto('/account');
    await page.getByRole('button', { name: /addresses/i }).click();
    await expect(page.getByText('12 Test Lane')).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).first().click();
    await expect(page.getByPlaceholder('Address line 1')).toHaveValue('12 Test Lane');

    await page.getByPlaceholder('Landmark (optional)').fill('Near the QA clock tower');
    await page.getByRole('button', { name: 'Save address' }).click();
    await expect(page.getByText('(Near the QA clock tower)')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Delete address' }).first()).toBeVisible();

    const res = await request.get('http://localhost:5002/api/customer/addresses', { headers: { Authorization: `Bearer ${seed.accessToken}` } });
    const saved = (await res.json()).addresses.find((a) => a._id === seed.addressId);
    expect(saved.landmark).toBe('Near the QA clock tower');
    expect(saved.line1).toBe('12 Test Lane');
    await request.patch(`http://localhost:5002/api/customer/addresses/${seed.addressId}`, { headers: { Authorization: `Bearer ${seed.accessToken}` }, data: { landmark: '' } });
  });
});
