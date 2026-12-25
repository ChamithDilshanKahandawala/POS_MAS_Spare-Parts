# QA fixes 2026-11-24: payouts, ledger, security and storefront fixes, plus two pre-deploy reviews

## Summary

This branch fixes what the 24 Nov QA run found (step IDs in brackets refer to `testguid.md`), adds three small features, and makes payout runs safe with production data created by the old code. Two independent pre-deploy reviews followed:
- **Review 1** found four High payout issues in the earlier fixes.
- **Review 2** (25 Nov) found one High ledger bug that has been on `main` since Milestone 7: a delivered order could end up with no sale entry, so its seller was never paid. It also found three Medium issues.

All of them are fixed here, each with a regression test that fails before the fix.

- **Before you deploy, read `DEPLOY.md`.** No migration is needed. There are three deploy-time steps: raise the payout hold to 7, deal with any old draft payout run, and run the integrity script before and after. The script now has 6 checks, including one for delivered orders that were never paid.
- 336 backend tests, 32 Playwright tests, the POS scripts and guide sections 2, 10, 11 and 14 all pass. Details are under "Test results".

## Fixes by area

### Security
- **Admin → Settings requires a fresh step-up** (password + code) before saving [11.13] (`ed45e11`). The console opens the step-up window when the API asks for it.
- **Public images load cross-origin**, and only those [7.1, 7.3, 11.9] (`e848147`). `Cross-Origin-Resource-Policy: cross-origin` is set on exactly four routes: listing photos, store logo, store banner and content banners. Every other response keeps helmet's `same-origin`.

### Payouts and ledger
- Excluding a seller from a draft run releases their entries, and a draft never marks anything paid. Internal settlements are now settled when the run is **approved** (`7c227c3`) [10.6].
- Creating a payout run no longer crashes on entries of deleted sellers. They are skipped, stay payable, and are listed on the run (`92e9e85`).
- **Refunded returns count toward the payout total** (`2e2bf57`). Before, return refunds, commission reversals and return shipping were claimed by a payout but not deducted from it.
- Review 1:
  - Old-style draft runs (created before this release) can be approved without debiting an internal seller twice. Excluding an internal seller from such a draft is refused (`9dfd80f`).
  - Mark paid and mark failed only work on payouts in an **approved** run, and a payout that was already paid or failed can't be removed from a draft (`84a5d4c`).
  - The **bank export refuses payouts whose total doesn't match their ledger entries** (pre-fix payouts), so nobody transfers the wrong amount (`6002438`).
  - Every settings save checks the payout hold it will store (`ecb8d75`).
- Review 2:
  - **A failed delivery posting no longer leaves a delivered order unpaid** (`5de63f0`). The sale and commission entries were written in parallel inside one transaction, which MongoDB doesn't support, and the order was marked "ledger posted" before that transaction. When the transaction failed, the order stayed delivered and marked posted, with no entries, and nothing ever posted it again. This happened live in dev during the review. Now the claim is inside the transaction and the writes run one at a time. Refund ledger rows are written one at a time too.

### Admin console
- Finance shows the store name when a seller has no display name [10.1] (`13f1513`).
- A customer who logs in to the console sees a "no access" page instead of an empty screen [3.7] (`79406a7`).

### Storefront
- Price filters send whole cents. A filter such as 19.99 sent 1998.9999999999998, the API refused it, and the page showed an error (`009265b`, review 2).

### POS
- Products are found by full or partial SKU, hyphens included [13.2] (`f793839`).
- The login page says "Your session expired" after a forced logout [13.3] (`fb4b187`).

### Integrity script (read-only) and dev tooling
- New read-only `scripts/check-payout-integrity.js` (`d2cb569`, `56405a9`, `c36bcae`). Guide: `marketplace-backend/scripts/README-integrity.md`.
- Review 2:
  - Following the runbook no longer leaves the check failing forever (`2cd8820`). A pre-fix payout marked failed isn't reported any more, since no money moved. An overpayment or double debit already corrected by an adjustment naming the payout is listed as "already corrected". Before, it stayed reported, which invited a second deduction.
  - New **check 6**: delivered orders with no sale entry, with the amount the seller is owed (`e4b211e`).
- The dev seed has a 10% commission category with a delivered, matured order in it [10.2] (`f9db222`), and uses a valid payout hold of 7 (`d9e2ec7`). The dev seed and e2e scripts delete a seller together with all its records (`e416399`).
- Test guide corrections (`a62ebbc`, `e35fa30`).

## New features
- **"Resend code"** on the console code page [3.5] (`0fa7a1b`). The 60-second cooldown and daily cap are enforced by the API, and it only works while a password-checked login is waiting for its code.
- **Search results have the same filters as category pages** (brand, condition, price, sort), kept in the URL [7.2] (`e9c9f53`).
- **Edit a saved address** in My account [7.6] (`fb63183`). It uses the existing `PATCH /api/customer/addresses/:id`, which validates every field and rejects unknown ones.

## Money changes in plain words

1. **A draft payout run no longer pays anyone.** Before, internal sellers (settled without a bank transfer) were marked paid the moment the draft was created, even if the owner later removed them from it. Now everything is only reserved in the draft and settled when the owner approves the run.
2. **Removing a seller from a draft really gives their money back to the queue.** Their entries become payable again and next week's run picks them up.
3. **Return refunds are now deducted from payouts.** Before, a refunded return was taken out of the seller's balance but not out of the payout amount, so those sellers were **overpaid**. Past payouts are **not** recalculated. The integrity script lists them (check 3), and the owner corrects each one with a ledger adjustment that names the payout.
4. **Old payouts with a wrong total can't be exported.** A payout created before the fix and not yet transferred has to be marked failed. The next run pays the right amount.
5. **Payouts can only be marked paid or failed after the run is approved**, matching what the console already showed.
6. **A delivered order always gets its sale and commission entries.** Before, a database hiccup at the moment of delivery could leave an order with none, and the seller was never paid for it. Past cases aren't fixed automatically. Integrity check 6 lists them with the amount owed, and the owner credits each one with an adjustment naming the order.

## Deploy notes (full steps in `DEPLOY.md`)

- **Payout hold → 7 days.** Production probably still has the default of 3, which is below the 7-day return window. Every Admin → Settings save is refused until it is raised. Raise it straight after the deploy, and send sellers `SELLER_NOTICE.md` (EN/SI/TA).
- **Old draft runs.** Approve any draft run before deploying if you can. If you can't, the new code handles it safely: approve debits once, and excluding an internal seller is refused.
- **Overpayment and unpaid-order check.** Run the read-only integrity script on production before and after the deploy:
  - Check 3, mismatched `in_payout` payouts: mark them failed.
  - Check 3, mismatched `paid` payouts: deduct with an adjustment naming the payout.
  - Check 6, delivered orders with no sale entry: credit with an adjustment naming the order.
  - Never edit old payouts, entries or orders.
- **New console env var:** `VITE_STOREFRONT_URL`.
- **Rollback:** see `DEPLOY.md`. Don't roll back the API while a draft run created by the new code is still open.

## Test results

| Suite | Result |
| --- | --- |
| Backend `npm test` (in-memory MongoDB) | 336/336 pass (330 before review 2, plus 6 new regression tests; each failed before its fix) |
| Backend `npm run lint` | clean |
| Console lint + build | pass |
| Storefront lint + build | pass |
| POS frontend build | pass (lint: the 25 known items, unchanged) |
| Playwright (`storefront/tests-e2e`) | 32/32 pass (31 + 1 new price-filter test) |
| POS scripts (`pos_backend/test-*.js`, 7 files) | all pass |
| Guide §2 health | `/health` 200; `X-Request-Id` on every response |
| Guide §10 Finance and payouts | 10.1–10.10 pass (API calls the console makes, local dev), plus the run page in a browser |
| Guide §11 Admin tools | 11.1–11.13 pass (11.10 Retry not run: no failed message exists in dev), plus the Settings step-up window in a browser |
| Guide §14 Security spot checks | 14.1–14.7 pass |
| Old-style draft run (created by `main`, acted on by this branch) | no double debit, nothing orphaned, the next run pays the right amount |
| Integrity script on `apexora_dev` | "No problems found." (exit 0) |

Full report: `qa-run/PREDEPLOY-REPORT-2.html` (review 2) and `qa-run/PREDEPLOY-REPORT.html` (review 1).

## Pre-deploy review findings and what was done

### Review 2 (25 Nov)

| # | Sev. | Where | Finding | Status |
| --- | --- | --- | --- | --- |
| R2-1 | High | `services/ledger.js` `postDeliveryLedgerEntries` (on `main`) | Sale + commission written in parallel inside a transaction, and the order claimed before it. A failed transaction left a delivered order with no entries, never retried, so the seller was never paid. Seen live in dev. | Fixed `5de63f0`; check 6 `e4b211e` |
| R2-2 | Medium | `services/returns.js:353` (on `main`) | Refund ledger rows written in parallel inside a transaction: an intermittent 500 on "Mark refunded" (rolls back, so retrying works) | Fixed `5de63f0` |
| R2-3 | Medium | `scripts/check-payout-integrity.js` checks 3 and 5 | After the runbook's own fix (mark failed, or a correcting adjustment) the check still failed, and could never pass. That invited a second deduction. | Fixed `2cd8820` |
| R2-4 | Medium | `SELLER_NOTICE.md` | Promised sellers no deductions after a payout. Not true: money is released at 7 days even with a return still open, and a later refund comes off the next payout. | Fixed `a0411df` |
| R2-5 | Low | `storefront/src/pages/SearchPage.jsx`, `CategoryPageMarketplace.jsx` | Price filter with paise sent non-integer cents, so the page showed an error | Fixed `009265b` |
| R2-6 | Medium | `routes/adminRoutes.js:866,873` | Mark paid/failed open to platform staff without step-up (as on `main`; review 1 #8) | Open: needs a product decision |
| R2-7 | Medium | `console/src/components/NoConsoleAccess.jsx:10` | Storefront link falls back to `localhost:5174` without `VITE_STOREFRONT_URL` (review 1 #9) | Open: deploy step |
| R2-8 | Low | `services/ledgerMaturity.js:33` (on `main`) | Entries become payable while a return requested in the window is still open | Open: product decision |
| R2-9 | Low | `routes/adminRoutes.js:588,610` (on `main`) | Raising or activating a category's return window above the stored hold isn't refused (integrity check 4 shows it) | Open |
| R2-10 | Low | `models/PlatformSettings.js:30` (on `main`) | Default `payoutHoldDays: 3` is below the 7-day rule, so a fresh database starts with every settings save refused | Open: product decision |
| R2-11 | Low | `console/src/pages/seller/FinancePage.jsx:16` | An internal seller sees "Settled internally" while the run is still a draft (it's settled on approval now) | Open |
| R2-12 | Low | `controllers/authController.js` | `verify-otp` has no per-code attempt limit; `resend-otp` shows whether a login is pending; the resend cooldown is check-then-save (review 1 #11–13) | Open |

### Review 1 (24 Nov)

| # | Sev. | Finding | Status |
| --- | --- | --- | --- |
| 1 | High | Approving an old-style draft debited internal sellers twice | Fixed `9dfd80f` (re-checked in review 2: one debit) |
| 2 | High | Excluding an internal seller from an old draft orphaned paid entries | Fixed `9dfd80f` (re-checked: refused, 409) |
| 3 | High | Mark paid/failed allowed in a draft; exclude then deleted the payout | Fixed `84a5d4c` (re-checked: 409) |
| 4 | High | Pre-fix `in_payout` payouts would be exported too high | Fixed `6002438` (re-checked: export refuses, names the payout) |
| 5 | Medium | Integrity script couldn't see a double settlement debit | Fixed `56405a9` |
| 6 | Medium | "Run still draft" checked outside the remove transaction | Fixed `84a5d4c` |
| 7 | Low | API save without `payoutHoldDays` skipped the hold check | Fixed `ecb8d75` |

The payout hold of 0 was not saved through a validation gap. The API allows 0 when `NODE_ENV` is `development` or `test`, by design. The first QA run set 0 that way on the dev API, and its later attempt to put back 3 was refused (below the 7-day minimum) without anyone noticing. In production, 0 is refused, and `PATCH /api/admin/settings` is the only code path that writes the hold.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
