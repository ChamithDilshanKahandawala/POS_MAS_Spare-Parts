# QA fixes 2026-11-24: payouts, security and storefront fixes, plus pre-deploy review

## Summary

This branch fixes what the 24 Nov QA run found (step IDs in brackets refer to `testguid.md`), adds three small features, and makes the payout runs safe with production data created by the old code. A separate pre-deploy review found four High payout issues in the earlier fixes; they are fixed here too, each with a regression test.

- **Before you deploy, read `DEPLOY.md`.** No migration is needed, but there are three deploy-time steps: raise the payout hold to 7, deal with any old draft payout run, and check old payouts with the integrity script.
- 330 backend tests, 31 Playwright tests, POS scripts and guide sections 2, 10, 11 and 14 all pass. Details are under "Test results".

## Fixes by area

### Security
- **Admin → Settings requires a fresh step-up** (password + code) before saving [11.13] (`ed45e11`). The console opens the step-up window when the API asks for it.
- **Public images load cross-origin**, and only those [7.1, 7.3, 11.9] (`e848147`). `Cross-Origin-Resource-Policy: cross-origin` is set on exactly four routes: listing photos, store logo, store banner and content banners. Every other response keeps helmet's `same-origin`.

### Payouts and ledger
- Excluding a seller from a draft run releases their entries, and a draft never marks anything paid. Internal settlements are now settled when the run is **approved** (`7c227c3`) [10.6].
- Creating a payout run no longer crashes on entries of deleted sellers. They are skipped, stay payable, and are listed on the run (`92e9e85`).
- **Refunded returns count toward the payout total** (`2e2bf57`). Before, return refunds, commission reversals and return shipping were claimed by a payout but not deducted from it.
- New since the review:
  - Old-style draft runs (created before this release) can be approved without debiting an internal seller twice. Excluding an internal seller from such a draft is refused (`9dfd80f`).
  - Mark paid and mark failed only work on payouts in an **approved** run, and a payout that was already paid or failed can't be removed from a draft (`84a5d4c`).
  - The **bank export refuses payouts whose total doesn't match their ledger entries** (pre-fix payouts), so nobody transfers the wrong amount (`6002438`).
  - Every settings save checks the payout hold it will store (`ecb8d75`).

### Admin console
- Finance shows the store name when a seller has no display name [10.1] (`13f1513`).
- A customer who logs in to the console sees a "no access" page instead of an empty screen [3.7] (`79406a7`).

### POS
- Products are found by full or partial SKU, hyphens included [13.2] (`f793839`).
- The login page says "Your session expired" after a forced logout [13.3] (`fb4b187`).

### Dev and test tooling
- The dev seed has a 10% commission category with a delivered, matured order in it [10.2] (`f9db222`), and uses a valid payout hold of 7 (`d9e2ec7`).
- The dev seed and e2e scripts delete a seller together with all its records (`e416399`).
- New read-only integrity script `scripts/check-payout-integrity.js` (`d2cb569`, plus `56405a9` for check 5 and `c36bcae`). How to use it: `marketplace-backend/scripts/README-integrity.md`.
- Test guide corrections (`a62ebbc`, `e35fa30`).

## New features
- **"Resend code"** on the console code page [3.5] (`0fa7a1b`). The 60-second cooldown and daily cap are enforced by the API, and it only works while a password-checked login is waiting for its code.
- **Search results have the same filters as category pages** (brand, condition, price, sort), kept in the URL [7.2] (`e9c9f53`).
- **Edit a saved address** in My account [7.6] (`fb63183`). It uses the existing `PATCH /api/customer/addresses/:id`, which validates every field and rejects unknown ones.

## Money changes in plain words

1. **A draft payout run no longer pays anyone.** Before, internal sellers (settled without a bank transfer) were marked paid the moment the draft was created, even if the owner later removed them from it. Now everything is only reserved in the draft and settled when the owner approves the run.
2. **Removing a seller from a draft really gives their money back to the queue.** Their entries become payable again and next week's run picks them up.
3. **Return refunds are now deducted from payouts.** Before, a refunded return was taken out of the seller's balance but not out of the payout amount, so those sellers were **overpaid**. Past payouts are **not** recalculated. The integrity script lists them (check 3), and the owner corrects each one with a ledger adjustment.
4. **Old payouts with a wrong total can't be exported.** A payout created before the fix and not yet transferred has to be marked failed. The next run pays the right amount.
5. **Payouts can only be marked paid or failed after the run is approved**, matching what the console already showed.

## Deploy notes (full steps in `DEPLOY.md`)

- **Payout hold → 7 days.** Production probably still has the default of 3, which is below the 7-day return window. Every Admin → Settings save is refused until it is raised. Raise it straight after the deploy, and send sellers `SELLER_NOTICE.md` (EN/SI/TA).
- **Old draft runs.** Approve any draft run before deploying if you can. If you can't, the new code handles it safely: approve debits once, and excluding an internal seller is refused.
- **Overpayment check.** Run the read-only integrity script on production before and after the deploy. Mismatched `in_payout` payouts: mark them failed. Mismatched `paid` payouts: the seller was overpaid, so deduct with an adjustment. Never edit old payouts.
- **New console env var:** `VITE_STOREFRONT_URL`.
- **Rollback:** see `DEPLOY.md`. Don't roll back the API while a draft run created by the new code is still open.

## Test results

| Suite | Result |
| --- | --- |
| Backend `npm test` (in-memory MongoDB) | 330/330 pass (322 before the review fixes, plus 8 new regression tests) |
| Backend `npm run lint` | clean |
| Console lint + build | pass |
| Storefront lint + build | pass |
| POS frontend build | pass (lint: the 25 known items, unchanged) |
| Playwright (`storefront/tests-e2e`) | 31/31 pass |
| POS scripts (`backend/test-*.js`, 7 files) | all pass |
| Guide §2 (automated checks + health) | pass |
| Guide §10 Finance and payouts | 10.1–10.10 pass (API-driven, local dev) |
| Guide §11 Admin tools | 11.1–11.13 pass (API-driven, local dev) |
| Guide §14 Security spot checks | 14.1–14.7 pass |
| Integrity script on `apexora_dev` after the run | no problems |

Full report: `qa-run/PREDEPLOY-REPORT.html`.

## Pre-deploy review findings and what was done

| # | Sev. | Where | Finding | Status |
| --- | --- | --- | --- | --- |
| 1 | High | `services/payoutRuns.js` `approveRun` | Approving a draft run created by the old code debited internal sellers a second time (reproduced in dev with a run created by `main`) | Fixed `9dfd80f` |
| 2 | High | `services/payoutRuns.js` `removeSellerFromRun` | Excluding an internal seller from an old draft left entries "paid" with their settlement deleted (reproduced in dev) | Fixed `9dfd80f` |
| 3 | High | `services/payoutRuns.js` `markPaid`/`markFailed`/`removeSellerFromRun` | The API allowed mark paid/failed in a draft run, and exclude then deleted the payout, leaving money marked paid with no payout record | Fixed `84a5d4c` |
| 4 | High | `controllers/adminPayoutController.js` `exportBankCsv` | Pre-fix `in_payout` payouts (total ignores return refunds) would be exported and transferred too high after deploy | Fixed `6002438` |
| 5 | Medium | `scripts/check-payout-integrity.js` | The integrity script couldn't see a settlement debited twice | Fixed `56405a9` |
| 6 | Medium | `controllers/adminPayoutController.js:44` | "Run still draft" was checked outside the transaction (race with approve) | Fixed `84a5d4c` |
| 7 | Low | `controllers/settingsController.js` | An API save without `payoutHoldDays` skipped the hold check | Fixed `ecb8d75` |
| 8 | Medium | `routes/adminRoutes.js:866,873` | Mark paid/failed allowed for platform staff, without step-up (as on `main`) | Open: needs a product decision |
| 9 | Medium | `console/src/components/NoConsoleAccess.jsx:10` | The storefront link falls back to `localhost:5174` if `VITE_STOREFRONT_URL` isn't set | Open: deploy step (env var) |
| 10 | Low | `storefront/src/pages/SearchPage.jsx:56` (and `CategoryPageMarketplace.jsx:79` on `main`) | A price filter like 10.07 sends non-integer cents, so the API returns 400 and the page shows an error | Open |
| 11 | Low | `controllers/authController.js:131` | `verify-otp` has no per-code attempt limit (only the per-IP limiter); resend gives a fresh 5-minute code (as on `main`) | Open |
| 12 | Low | `controllers/authController.js:118` | `resend-otp` responses show whether a user id has a login waiting (ids aren't guessable) | Open |
| 13 | Low | `services/otpDelivery.js:38` | The resend cooldown is check-then-save, so two simultaneous requests can both send (as on `main`) | Open |

The payout hold of 0 was not saved through a validation gap. The API allows 0 when `NODE_ENV` is `development` (by design). The first QA run set 0 that way, and its later attempt to put back 3 was refused (below the 7-day minimum) without anyone noticing.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
