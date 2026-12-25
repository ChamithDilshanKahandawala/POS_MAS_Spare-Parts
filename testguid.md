# Apexora — Full Project Test Guide

Test each feature one at a time, in order. Tick each box `[x]` when it passes. If something fails, write the step number, what you did, what you expected and what happened in the **Bug log** at the bottom.

Sections 1–2 are setup and automated checks. Sections 3–12 are manual tests of the marketplace. Section 13 covers the POS system.

---

## 1. Setup

### 1.1 Start everything (one terminal per line)

| App | Folder | Command | URL |
| --- | --- | --- | --- |
| Marketplace API | `marketplace-backend` | `npm run dev` | http://localhost:5002 |
| Console (admin + seller) | `console` | `npm run dev` | http://localhost:5175 |
| Storefront (marketplace mode) | `storefront` | `npm run dev` | http://localhost:5174 |
| POS API | `pos_backend` | `npm run dev` | http://localhost:5001 |
| POS frontend | `pos_frontend` | `npm run dev` | http://localhost:5173 |

> ⚠️ **POS frontend safety:** `pos_frontend/.env` points at the **production** Railway API. Before testing, create `pos_frontend/.env.development.local` containing `VITE_API_URL=http://localhost:5001`, then restart the frontend. Otherwise your test sales go into the real shop's data.

If a port is busy: `lsof -i :5002` (or the other port), then stop the old process.
On a Mac on battery, run long commands with `caffeinate -i <command>` so the machine doesn't sleep in the middle.

### 1.2 Reset test data

```bash
cd marketplace-backend && npm run seed:dev -- --yes   # marketplace dev DB (apexora_dev)
cd pos_backend && npm run seed:dev -- --yes               # POS dev DB (storefront_dev)
```

- [ ] Both seed commands finish with no errors. (Without `-- --yes` the scripts refuse to run, on purpose: they wipe data.)
- [ ] The marketplace seed prints a "Commission demo" line: Vehicle Parts › Bike is set to 10% and a delivered Partner Store order exists in it (used in 10.2).

### 1.3 Test accounts

**Marketplace** (all passwords `DevPass123!`):

| Email | Role | Use for |
| --- | --- | --- |
| `owner@apexora.test` | Platform owner | Everything in Admin, including staff and payouts |
| `staff@apexora.test` | Platform staff | Admin work without owner-only pages |
| `seller-a-owner@apexora.test` | Seller A owner (bank pending) | Seller pages |
| `seller-a-staff@apexora.test` | Seller A staff | Checking staff limits |
| `seller-b-owner@apexora.test` | Seller B owner (bank verified) | Payouts |
| `seller-c-owner@apexora.test` | Seller C owner (suspended store) | Suspension checks |
| `customer@apexora.test` | Customer | Storefront shopping |

**POS:** `dev.admin@mas.test` / `DevAdmin123!` (admin) and `dev.customer@mas.test` / `DevCustomer123!` (customer).

### 1.4 Where to find OTP codes and emails

Marketplace login has two steps. In dev, no real email or SMS is sent. Every code and link is printed in the **Marketplace API terminal** as `📨 [email:console]` or `📨 [sms:console]`. You can also see them in Console → Admin → **Messages** (codes are masked there).

---

## 2. Automated checks (run these first)

| # | Folder | Command | Expected |
| --- | --- | --- | --- |
| 2.1 | `marketplace-backend` | `npm test` | All tests pass (310 at last count) |
| 2.2 | `marketplace-backend` | `npm run lint` | No errors |
| 2.3 | `console` | `npm run lint && npm run build` | No errors, build succeeds |
| 2.4 | `storefront` | `npm run lint && npm run build` | No errors, build succeeds |
| 2.5 | `pos_frontend` | `npm run build` | Build succeeds (`npm run lint` still reports 25 known cleanup items: 23 errors, 2 warnings) |
| 2.6 | `marketplace-backend`, then `storefront`, then `marketplace-backend` | `node scripts/e2e-seed.js` → `npx playwright test` → `node scripts/e2e-teardown.js` | All 31 pass. **Run the seed first and the teardown after** (the specs need its data). The marketplace API (5002) and POS API (5001) must be running; the console (5175) and POS frontend (5173) must be running too, or the two specs that use them are skipped. |
| 2.7 | `pos_backend` | `node test-sale.js` | "All checks passed." (needs the POS API running) |
| 2.8 | `pos_backend` | `node test-auth.js`, `node test-integration-api.js`, `node test-product-search.js`, and the other `test-*.js` files | Each run passes |

- [ ] 2.1 · [ ] 2.2 · [ ] 2.3 · [ ] 2.4 · [ ] 2.5 · [ ] 2.6 · [ ] 2.7 · [ ] 2.8

Health check:
- [ ] Open http://localhost:5002/health. It shows status `200` with message counts.
- [ ] Every response has an `X-Request-Id` header (browser DevTools → Network).

---

## 3. Login and account security (Console, http://localhost:5175)

- [ ] **3.1** Log in as `owner@apexora.test` with the right password. You go to the OTP page.
- [ ] **3.2** Copy the code from the API terminal. Entering it opens `/admin`.
- [ ] **3.3** A wrong OTP shows an error and does not log you in.
- [ ] **3.4** A wrong password shows an error and does **not** say whether the email exists.
- [ ] **3.5** On the OTP page the **Resend code** button counts down from 60 s. When it is enabled, clicking it sends a new code (the old one stops working). A second request within a minute is refused with "Please wait N seconds…".
- [ ] **3.6** Log out, then open `/admin` directly. You are sent to `/login`.
- [ ] **3.7** Log in as `customer@apexora.test`. The console shows "This account can't use the Apexora console. It is for sellers and Apexora staff." with **Log out** and a link to the storefront, and no admin or seller data.
- [ ] **3.8** Log in as `seller-c-owner@apexora.test`. The store shows as suspended, and selling actions are blocked.
- [ ] **3.9** Log in as `staff@apexora.test`. The owner-only **Platform staff** page is missing or refused.

---

## 4. Seller onboarding

- [ ] **4.1** Log out. Open `/apply` and fill in the seller application with documents. A success message appears.
- [ ] **4.2** As owner, open Admin → **Applications**. The new application is listed.
- [ ] **4.3** Open it. Documents open, and you can tick the checklist and add notes.
- [ ] **4.4** Use **Request info**. The applicant gets an email (check the API terminal).
- [ ] **4.5** **Approve** it. A seller is created and an invite email with a link is printed.
- [ ] **4.6** Open the invite link (`/invite/<token>`), set a password and log in. The seller home page opens.
- [ ] **4.7** Reject a second test application. A rejection email is sent.

---

## 5. Seller: store setup (log in as `seller-a-owner@apexora.test`)

- [ ] **5.1** **Home** (`/seller`) loads with the next steps and counts.
- [ ] **5.2** **Store settings**: change the description, then upload a logo and banner. They show after a refresh.
- [ ] **5.3** **Bank account**: saving asks for a step-up OTP. After it, the bank status is "pending".
- [ ] **5.4** **Staff** (owner only): invite a staff member. An invite email is printed. Removing a staff member works.
- [ ] **5.5** Log in as `seller-a-staff`. The Staff and Finance pages are hidden or refused.
- [ ] **5.6** **Notifications**: change the email/SMS choices and the phone number. Changing the phone asks for the password, and a "phone changed" email is printed.
- [ ] **5.7** **Activity log** lists the actions you just did.
- [ ] **5.8** **Categories & fees** shows categories and commission rates.

---

## 6. Seller: products and catalog

- [ ] **6.1** **Products → New**: complete the wizard (category, vehicle fit, photos, price, stock) and submit. The status becomes "pending review".
- [ ] **6.2** Leaving a required field empty shows a clear error on that step.
- [ ] **6.3** As owner, open Admin → **Listing review**. Approve the listing. It goes live on the storefront.
- [ ] **6.4** Reject another listing with a reason. The seller sees the reason.
- [ ] **6.5** Seller: **Hide** a live listing, then check that it disappears from the storefront. **Show** it again.
- [ ] **6.6** Edit the price and stock of a live listing. The storefront shows the new values.
- [ ] **6.7** **Import from POS** (`/seller/products/import-pos`). With the POS API running, POS products are listed and can be imported.
- [ ] **6.8** Admin → **Catalog**: add a category, rename it, reorder it and delete it. Admin → **Catalog → Vehicles**: add a make and model.
- [ ] **6.9** Admin: **Suspend** a listing, then reinstate it.

---

## 7. Storefront shopping (http://localhost:5174)

- [ ] **7.1** The home page loads with categories, products and any published banners.
- [ ] **7.2** **Search**: type a part name. Results appear. The search page has the same filters as category pages (sort, condition, brand, price); applying one updates the URL, and reloading that URL keeps it. **Clear all** keeps the search term.
- [ ] **7.3** Open a category page, a product page and a store page (`/store/<slug>`).
- [ ] **7.4** **Register** a new customer. **Log in** with it.
- [ ] **7.5** **Forgot password**: a reset link is printed. Open it, set a new password and log in with the new one.
- [ ] **7.6** **My account**: edit your profile; add an address; click **Edit** on it, change a field and save; delete it with the trash button; add a vehicle.
- [ ] **7.7** Add items from **two different sellers** to the cart. Change the quantity and remove an item.
- [ ] **7.8** **Checkout**: the totals and delivery fee are correct. Placing a cash-on-delivery order opens the order success page.
- [ ] **7.9** The order splits into one parcel per seller. An "order placed" email is printed for the customer, and a "new order" message for each seller.
- [ ] **7.10** **My orders** shows the order and its parcels.
- [ ] **7.11** Cancel a new order. This works while every parcel is still "new" or "confirmed".
- [ ] **7.12** Change the language to සිංහල, then to தமிழ். The text changes and nothing is broken.
- [ ] **7.13** At phone width (DevTools → 375px) there is no sideways scrolling on the main pages.
- [ ] **7.14** The About, Delivery, Returns, Terms and Privacy pages load.

---

## 8. Seller: orders

As Seller A, open **Orders**.

- [ ] **8.1** The new order from 7.8 shows. The customer's email is never shown; phone and address are visible while the parcel is being fulfilled and are masked some time after delivery or cancellation.
- [ ] **8.2** **Confirm**, then **Pack**, then **Ship** (with courier and tracking number), then **Deliver**. The status changes each time, and the customer gets "shipped" and "delivered" messages.
- [ ] **8.3** Make another order and **Cancel** it with a reason. The stock goes back up.
- [ ] **8.4** Make another order. Ship it, choose **Failed delivery**, then **Returned**. The stock goes back up.
- [ ] **8.5** **Mark recorded in POS** works on a delivered order.
- [ ] **8.6** As owner, open Admin → **Orders**. All orders are visible. Open one, add a note, and use **Cancel** and **Move on**.

---

## 9. Returns and disputes

- [ ] **9.1** As the customer, open a delivered order and request a return with a reason and photos. The status is "requested", and the seller gets a message.
- [ ] **9.2** Seller → **Returns**: open it. Photos load. **Accept** it.
- [ ] **9.3** Seller marks the item **Received**. The customer can then be refunded.
- [ ] **9.4** Make another return. The seller **rejects** it, and it can be **escalated**.
- [ ] **9.5** As owner, open Admin → **Returns & disputes**. Open the escalated one and **decide** it (customer or seller wins). Both get the decision message in their own language.
- [ ] **9.6** Admin **Refund**: the status becomes "refunded" and a refund message is sent.
- [ ] **9.7** You can't request two open returns for the same order line.
- [ ] **9.8** The return pages work at phone width.

---

## 10. Finance and payouts (owner account)

- [ ] **10.1** Admin → **Finance**: the overview and the seller balances load.
- [ ] **10.2** Open Partner Store's ledger. Delivered orders show sale and commission entries (there are no separate fee entries). The seeded order in Vehicle Parts › Bike (10%) shows a sale of Rs 2,500 and a commission of −Rs 250.
- [ ] **10.3** Add a manual **adjustment**. It needs step-up OTP and shows in the ledger.
- [ ] **10.4** **COD remittance upload**: upload `marketplace-backend/scripts/sample-remittance.csv` and map the columns. Its tracking numbers (TX-SAMPLE-…) belong to no order, so its rows show as unknown. Then upload a CSV with your own delivered parcels' tracking numbers and exact COD amounts: those rows match. "COD not received" only lists parcels delivered more than the setting's number of days ago.
- [ ] **10.5** Admin → Sellers → Seller B: verify the bank account. For Seller A, reject it with a reason.
> Before 10.6: only **one payout run per week** is allowed (it can't be deleted), and a seller is only included when they have a matured, payable balance of at least the minimum (Rs 1,000). Mudiyanse is settled internally (no bank transfer): its entries are only marked paid when the run is approved. After `seed:dev`, Partner Store already has a matured, payable order (the commission demo, back-dated past the hold). Don't lower the payout hold to test: it must stay at least 7 days (the longest return window). Orders you deliver yourself mature after the hold, once their COD is matched (10.4), when the daily ledger job runs.

- [ ] **10.6** **Create a payout run**. Open it, exclude a seller (their entries go back to payable and are picked up by next week's run; there is no "include"), then **approve** it (step-up OTP). If any entries belong to a seller that no longer exists, the run shows "N entries skipped: seller not found".
- [ ] **10.7** **Export CSV** downloads a file.
- [ ] **10.8** **Mark paid** on one payout (the seller gets "payout paid") and **Mark failed** on another (the seller gets "payout failed").
- [ ] **10.9** Seller B → **Finance**: balances, ledger, statements and CSV export all match.
- [ ] **10.10** Change a seller's settlement mode. The change is recorded in the audit log.

---

## 11. Admin tools

- [ ] **11.1** **Overview** (`/admin`): the numbers match the data you created.
- [ ] **11.2** **Sellers**: search and filter. Open a seller, change their status (suspend, then reactivate), set overrides, and use **View as** seller.
- [ ] **11.3** **Customers**: search for a customer and open their detail. You see orders, returns and stats, with the phone masked.
- [ ] **11.4** Deactivate a customer with a reason. That customer can no longer log in. Reactivate them, and they can log in again.
- [ ] **11.5** A customer who is also a store member shows a "runs a store" notice instead of the Deactivate button.
- [ ] **11.6** **Send password reset** prints a reset email.
- [ ] **11.7** **Content**: edit the Terms page (title and body), save it as a draft, and check that the storefront still shows the old text. **Publish** it, and the storefront shows the new text within about a minute. **Unpublish** it, and the built-in text comes back.
- [ ] **11.8** **Content → Announcement**: publish it with a link. The bar shows at the top of the storefront. A start date in the future hides it.
- [ ] **11.9** **Content → Banners**: create a banner, upload an image and publish it. It shows on the storefront home. Delete it.
- [ ] **11.10** **Messages**: the list shows the sent emails and SMS, with recipients masked. Filtering by status works, and **Retry** on a failed message works. (The dev console provider never fails, so a failed message only exists if a send really failed.)
- [ ] **11.11** **Audit log**: actions from the tests above are listed. **Export CSV** works.
- [ ] **11.12** **Platform staff** (owner only): invite a staff member, change their role and remove them.
- [ ] **11.13** **Settings**: change a platform setting and click Save. If you haven't confirmed in the last 5 minutes, the step-up window (password + code) opens first; after it the save succeeds and is in the audit log.

---

## 12. Seller performance

- [ ] **12.1** Seller A → **Performance** loads with charts for orders, sales and on-time dispatch.
- [ ] **12.2** After you place and deliver a new order, the numbers update within 5 minutes.
- [ ] **12.3** Changing the date range redraws the charts. The labels are readable at phone width.
- [ ] **12.4** Top listings show the right quantities and sales.

---

## 13. POS system (http://localhost:5173, local API only — see the warning in 1.1)

Log in as `dev.admin@mas.test` / `DevAdmin123!`.

- [ ] **13.1** **Dashboard** loads with today's numbers.
- [ ] **13.2** **Inventory**: the list loads (not a blank page). Search by name and by full or partial SKU (e.g. `DEV-TOYS-30`, `TOYS-30`); the exact SKU is first. Add, edit and deactivate a product. The buying price is visible to the admin.
- [ ] **13.3** **Inventory, expired session**: in DevTools → Application → Local Storage, edit `posUser` and remove its `token` (or make it invalid), then reload Inventory. You are sent to `/login?reason=expired` and the login page shows "Your session expired. Please log in again." (no blank page).
- [ ] **13.4** **POS (billing)**: add items, apply an item discount and a bill discount, then pay by Cash. The change is correct, and pressing Enter completes the sale.
- [ ] **13.5** Pay by card and by KOKO. The KOKO charge is editable and saved.
- [ ] **13.6** After a sale, the stock of those products goes down in Inventory.
- [ ] **13.7** **Sales history**: the sale is listed and its receipt opens.
- [ ] **13.8** **Web orders** and **WhatsApp orders** pages load and can update an order's status.
- [ ] **13.9** **Customers** and **Suppliers**: add, edit and delete one of each.
- [ ] **13.10** **Analytics** charts load. **Alerts** shows low-stock items.
- [ ] **13.11** **Users** (admin only): add a staff user. Log in as that staff user. The Users page and profit figures are hidden.
- [ ] **13.12** **E-commerce customers** page loads (admin only).
- [ ] **13.13** **Print agent** (shop PC only): `GET http://localhost:9100/health` is OK and `/test` prints a sample receipt.
- [ ] **13.14** POS storefront mode (the current live shop site). In `storefront`, run:
  `VITE_DATA_SOURCE=pos VITE_API_URL=http://localhost:5001 npx vite --port 5180`
  Then browse, register, check out and view orders at http://localhost:5180.
  > ⚠️ Don't use `--mode production` for this: it points at the **live** Railway API and would place real orders.

---

## 14. Security spot checks

- [ ] **14.1** As a customer, call an admin API (for example `GET http://localhost:5002/api/admin/customers` with the customer's token). The result is `403`.
- [ ] **14.2** Seller A can't open Seller B's order by changing the ID in the URL (`404` or `403`).
- [ ] **14.3** A customer can't open another customer's order or return.
- [ ] **14.4** A content link set to `javascript:alert(1)` is refused.
- [ ] **14.5** Uploading a non-image file as a logo or banner is refused.
- [ ] **14.6** Too many quick login attempts are rate-limited.
- [ ] **14.7** In the Messages page and the API logs, OTP codes are never shown in full (outside the dev console provider).

---

## Bug log

| # | Step | What I did | Expected | Actual | Fixed? |
| --- | --- | --- | --- | --- | --- |
| 1 | | | | | |
| 2 | | | | | |
| 3 | | | | | |
