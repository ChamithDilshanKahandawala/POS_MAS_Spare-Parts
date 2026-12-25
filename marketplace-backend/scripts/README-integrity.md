# Payout integrity check

`scripts/check-payout-integrity.js` reads the payout and ledger data and reports problems. It is **read-only**. It only runs `find`, `distinct` and `aggregate` queries, and it connects with `autoIndex` and `autoCreate` turned off, so it doesn't create indexes or collections either. On production, run it as a database user that has only the `read` role, so a write would fail even if one were attempted.

## How to run it

From `marketplace-backend/`:

```bash
# Dev (apexora_dev, from .env.development)
node scripts/check-payout-integrity.js

# Production: use a read-only user (see DEPLOY.md, "Create a read-only user")
NODE_ENV=production MONGO_URI='mongodb+srv://apexora_readonly:<password>@<cluster-host>/<prod-db-name>?retryWrites=true&w=majority' \
  node scripts/check-payout-integrity.js | tee integrity-$(date +%Y%m%d-%H%M).txt
```

The first line shows which database and host it connected to. **Check that line before reading the rest.** The script refuses to run against the POS databases (`sparepartspos`, `storefront_dev`).

## Exit codes

| Code | Meaning |
| --- | --- |
| `0` | No problems found. |
| `1` | Problems found. The report lists them. |
| `2` | The check couldn't run (no `MONGO_URI`, wrong database, can't connect). Nothing was checked. |

## The checks and what to do

Each check prints ✅ or ❌, a count, and up to 50 rows as JSON. Amounts are in cents (`150000` = Rs 1,500.00).

### 1. Ledger entries marked paid with no payout/settlement record

**Meaning:** an entry has `status: 'paid'`, but no payout links it, or the payout it points to no longer exists. Money is recorded as paid without a record of the payment.

**Usual cause:** an internal seller was excluded from a draft run created by the old code, before this release. The old draft had already marked their entries paid, and excluding the seller deleted the settlement.

**What to do:**
1. Look the entries up by id, and find the deleted payout's run in the audit log (`finance.payout_run.remove_seller`).
2. Decide with finance whether the seller really received the money (internal sellers get no bank transfer).
3. If they didn't, credit them with an **adjustment** for the missing amount (Admin → Finance → seller → Add adjustment, reason "Correction: settlement removed from run <week>"). **Never edit or delete the old entries.**

### 2. Ledger entries whose seller no longer exists

**Meaning:** entries point at a seller document that is gone. The app never hard-deletes sellers, so in production this means someone deleted data by hand.

**What to do:** don't delete the entries. Restore the seller from a backup if possible. Payout runs skip these entries and list them as "N entries skipped: seller not found". Payable money stays payable until this is fixed.

### 3. Payouts whose total doesn't match their linked entries

**Meaning:** the payout's stored `netCents` differs from the sum of the entries it claimed (`linkedSumCents`). Before the refund fix (commit `2e2bf57`), refunded returns (`return_refund`, `return_commission_reversal`, `return_shipping`) were claimed by payouts but left out of the total.

Payouts marked **failed** aren't checked: no money moved, and their entries went back to payable, so a later run pays the correct amount.

What to do depends on the payout's `status`:

- **`in_payout` (not transferred yet):** don't transfer it. In the console, **Mark failed** on that payout, with the reason "Total did not match its entries (pre-fix payout)". Its entries go back to payable, and the next payout run pays the correct amount. The bank export refuses to include such a payout anyway.
- **`paid` (already transferred): the seller was overpaid** by `netCents − linkedSumCents`.
  1. **Never edit the old payout or its entries.**
  2. Add a negative **adjustment** to that seller for the overpaid amount, for example `-50000`, reason "Correction: return refund not deducted in payout <payout id>". It is payable at once, so it is deducted from the seller's next payout.
  3. If the seller's next payable balance would go below zero, agree on a repayment with them first.
  4. Tell the seller before the adjustment appears in their ledger (see SELLER_NOTICE.md for tone).
- **`settled_internally`:** same as `paid`, but no bank money moved. Add the correcting adjustment so the ledger is right.

**The reason must contain the payout id.** Once the adjustments naming a payout add up to exactly `linkedSumCents − netCents`, the check lists that payout under "already corrected" and no longer counts it as a problem. If the row still shows as a problem with `correctedCents`, the adjustments so far don't add up to `correctionNeededCents`: add only the difference. **Never deduct again for a payout listed as corrected.**

### 4. Payout hold

**Meaning:** shows the stored payout hold (days a sale waits before it becomes payable) and the minimum allowed, which is the longest return window of any active, returnable category.

- **Not valid, below the minimum:** every Admin → Settings save is refused until the hold is raised. Raise it to at least the minimum in Admin → Settings, in the same save.
- **0 outside development:** not allowed in production. Raise it the same way.

### 5. Payouts with no settlement debit, or more than one

**Meaning:** each paid payout (and each internal settlement once its run is approved) must have exactly **one** `payout` ledger entry, its debit.

- **`payoutEntries: 2` or more:** the seller's ledger was debited more than once (`extraDebitCents` is the excess, negative). Usual cause: a draft run created by the old code was approved by code without this release's fix. Add a positive **adjustment** for the excess (reason "Correction: settlement <payout id> debited twice"). Don't delete the extra entry.
- **`payoutEntries: 0` on a `paid` payout:** the payment was recorded without its debit, so the seller's balance looks higher than it is. Check the payout in the console. If the bank transfer happened, add a negative adjustment for `netCents`, with the payout id and the bank reference in the reason (for example "Correction: debit missing for payout <payout id>, bank ref <ref>").

As in check 3, an adjustment whose reason contains the payout id and which cancels `extraDebitCents` exactly marks the row as "already corrected".

### 6. Delivered orders with no sale ledger entry

**Meaning:** a seller order is `delivered`, but it has no `sale` ledger entry, so the seller is never paid for it. Before commit `5de63f0`, a delivery whose ledger transaction failed (the API answered 500 on "Delivered") left the order like this, and nothing posted it again. `expectedNetCents` is what its entries would have added up to (items total − commission).

**What to do:**
1. Check the order in the console (Admin → Orders) and the seller's ledger. Orders delivered before the ledger existed (before Milestone 7) also show up here: decide with finance whether the seller was paid for those outside the ledger. If they were, leave them and note it.
2. Otherwise credit the seller with an **adjustment** for `expectedNetCents`, with the **order number** in the reason, for example "Correction: ledger entries missing for order APX-2611-00132-2". Once the adjustments naming the order add up to exactly `expectedNetCents`, the check lists it as "already corrected". **Never deduct or credit again for an order listed as corrected.**
3. Don't change the order or set `ledgerPostedAt` by hand.

## When to run it

- Before every deploy that touches payouts, and straight after it.
- Before approving the first payout run after a deploy.
- Any time a seller's balance looks wrong.

Keep the output file (`integrity-YYYYMMDD-HHMM.txt`) with the deploy notes.
