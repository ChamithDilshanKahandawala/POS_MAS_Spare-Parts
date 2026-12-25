# Deploy runbook: `fix/qa-2026-11-24`

For: the person deploying this branch to production. Follow the steps in order. Each step says what to run and what you should see. Stop at any ❌ and go to "If something goes wrong".

Placeholders, fill them in once:

| Placeholder | Meaning |
| --- | --- |
| `<cluster-host>` | Production Atlas host, for example `cluster0.xxxxx.mongodb.net` |
| `<prod-db>` | Production marketplace database name (not `apexora_dev`, `sparepartspos` or `storefront_dev`) |
| `<api-url>` | Production marketplace API, for example `https://api.apexora.lk` |
| `<console-url>` | Production console URL |
| `<storefront-url>` | Production storefront URL |

## What this repo says about hosting

- **POS API (`pos_backend/`)** runs on **Railway**: `pos_backend/server.js` trusts Railway's proxy, and `storefront/.env.production` points at `https://posmasspare-parts-production.up.railway.app`.
- **Storefront (`storefront/`)** is a Vite app with a `vercel.json`, so it is on **Vercel**. Its committed `.env.production` builds it in **POS mode** (`VITE_DATA_SOURCE` unset). The marketplace storefront features are only live if `VITE_DATA_SOURCE=marketplace` and `VITE_MARKETPLACE_API_URL` are set in the Vercel project settings. Check them there.
- **POS frontend (`pos_frontend/`)** is a Vite app; its `.env` points at the Railway POS API (Vercel or a similar static host).
- **POS folders were renamed** from `backend/` → `pos_backend/` and `frontend/` → `pos_frontend/`. Before deploying a commit with the new names, change the **Root Directory** setting of the POS service in Railway to `pos_backend`, and the POS frontend project's root directory on its host to `pos_frontend`. Otherwise those builds fail because the old folder is gone. Copy the real `.env` files across too if a host or machine keeps them in the folder (they are not in git).
- **Marketplace API (`marketplace-backend/`) and console (`console/`)**: the repo has **no deploy config** for them. `npm start` runs `NODE_ENV=production node server.js`. The console calls `/api` on its own origin, so in production it must be served behind the same domain or proxy as the API. Use whatever host you set up for them (Railway if that's where the API is). The steps below say "redeploy the service" without assuming a host.

## New or changed environment variables

| App | Variable | Change |
| --- | --- | --- |
| Console (build time) | `VITE_STOREFRONT_URL` | **New.** Set it to `<storefront-url>`. It is used by the "Go to the storefront" button on the new "no console access" page. If it isn't set, the button links to `http://localhost:5174`. |
| Marketplace API | none | No new variables. `OTP_RESEND_COOLDOWN_SECONDS` already exists. The console's "Resend code" countdown assumes 60 seconds, the default. |
| Storefront, POS API, POS frontend | none | No changes. |

No database migration is needed (see "Data shape", B4, in `qa-run/PREDEPLOY-REPORT-2.md`). The only new field, `PayoutRun.skipped`, is optional and defaults to empty.

---

## Before

### B1. Create a read-only database user

Atlas UI: **Database Access → Add New Database User**
- Authentication: password. Username `apexora_readonly`, and a generated password.
- Database user privileges: **Specific privileges → `read` on `<prod-db>`** (not "Read and write").
- Optional: "Restrict access to specific clusters", the production cluster only. Set a temporary-user expiry of 1 week.

Or with the Atlas CLI:

```bash
atlas dbusers create --username apexora_readonly --password '<strong password>' \
  --role read@<prod-db> --deleteAfter <ISO date one week ahead>
```

✅ You should see the user listed with role `read@<prod-db>` only.

### B2. Run the integrity check on production (read-only)

From a machine with this branch checked out, run `npm ci` in `marketplace-backend/`, then:

```bash
cd marketplace-backend
NODE_ENV=production MONGO_URI='mongodb+srv://apexora_readonly:<password>@<cluster-host>/<prod-db>?retryWrites=true&w=majority' \
  node scripts/check-payout-integrity.js | tee ../integrity-before-$(date +%Y%m%d-%H%M).txt
echo "exit code: $?"
```

✅ The first line reads `Payout integrity check (READ-ONLY) — NODE_ENV=production, database "<prod-db>" on <cluster-host>`. Check it's the right database.

Expected results and what to do with them (details in `marketplace-backend/scripts/README-integrity.md`):

| Check | Expected now | If ❌ |
| --- | --- | --- |
| 1. paid without payout record | 0 | An internal seller was excluded from an old draft. Note the entries and fix with an adjustment after deploy. Not a deploy blocker. |
| 2. orphan entries | 0 | Don't delete anything. Ask before deploying. |
| 3. totals mismatch | Possibly > 0 (payouts from before the refund fix) | Write down each payout id and status. **`in_payout`: don't transfer it**; you'll mark it failed after deploy (A4). **`paid`: the seller was overpaid.** Deduct with an adjustment after deploy. Never edit the old payout. |
| 4. payout hold | Probably **NOT valid (3 days, minimum 7)** | Expected. Raised in A1. |
| 5. settlement debits | 0 | If > 0, note it and fix with an adjustment after deploy. |
| 6. delivered orders with no sale entry | Possibly > 0 (orders hit by the delivery-posting bug fixed in `5de63f0`, or delivered before the ledger existed) | Note each order. After deploy, credit each one the README says to, with the order number in the reason. Not a deploy blocker. |

Exit code `1` is expected because of check 4 (and checks 3 or 6 if they list anything). Keep the output file.

### B3. Check that no payout run is in draft

Admin console: **Admin → Finance → Payout runs**. Look at the Status column. Or with the read-only user:

```bash
mongosh 'mongodb+srv://<cluster-host>/<prod-db>' --username apexora_readonly --eval '
  printjson(db.payoutruns.find({ status: "draft" }, { weekKey: 1, createdAt: 1 }).toArray());
  printjson(db.payouts.aggregate([
    { $match: { status: "in_payout" } },
    { $lookup: { from: "payoutruns", localField: "payoutRun", foreignField: "_id", as: "run" } },
    { $project: { seller: 1, netCents: 1, run: { $first: "$run.weekKey" }, runStatus: { $first: "$run.status" } } }
  ]).toArray());'
```

✅ Best case: the first list is `[]` (no draft run).

If a draft run exists: **approve it before deploying**, with the current (old) code, if it is ready. Otherwise leave it: the new code handles drafts created by the old code. Approving debits an internal seller only once, and excluding an internal seller from such a draft is refused, with the message "Approve the run instead". Don't exclude internal sellers from an old draft before the deploy either: the old code orphans their entries (integrity check 1).

The second list shows bank payouts still waiting to be marked paid or failed. Cross-check them against check 3: a waiting payout whose total doesn't match must not be transferred.

### B4. Back up the database

1. Atlas: **Backup → Take snapshot now** on the production cluster, with the description `pre-deploy fix/qa-2026-11-24`. ✅ The snapshot shows as "Completed".
2. A logical backup as well, which you can keep yourself:

```bash
mongodump --uri='mongodb+srv://apexora_readonly:<password>@<cluster-host>/<prod-db>' \
  --archive=apexora-prod-$(date +%Y%m%d-%H%M).archive.gz --gzip
```

✅ It ends with `done dumping <prod-db>.<collection>` lines, including `ledgerentries`, `payouts`, `payoutruns` and `platformsettings`. `read` is enough for mongodump.

3. **Check that the backup restores**, into a local throw-away MongoDB, never into production:

```bash
docker run -d --name restore-check -p 27099:27017 mongo:7
mongorestore --uri='mongodb://localhost:27099' --archive=apexora-prod-<stamp>.archive.gz --gzip \
  --nsFrom='<prod-db>.*' --nsTo='restorecheck.*'
mongosh 'mongodb://localhost:27099/restorecheck' --quiet --eval '
  ["ledgerentries","payouts","payoutruns","sellers","orders","users"].forEach(c => print(c, db[c].countDocuments()))'
docker rm -f restore-check
```

✅ The counts match production (run the same `countDocuments` with the read-only user against `<prod-db>`).

### B5. Migration dry run

None needed: this release adds no required fields and no indexes. Skip.

---

## Deploy

Deploy in this order. Each step is safe on its own: new APIs only add things, so old frontends keep working while the next step rolls out.

1. **Marketplace API** (`marketplace-backend/`): redeploy the service from the branch's merge commit.
   ✅ `curl -s <api-url>/health` returns `{"ok":true,"db":"up",…}` with status 200. The logs show `MongoDB connected — database: "<prod-db>" (NODE_ENV=production)`.
2. **Console** (`console/`): set `VITE_STOREFRONT_URL=<storefront-url>` in the build environment, then rebuild and deploy.
   ✅ The login page loads. After the password, the code page shows **"Resend code in 60s"**.
3. **Storefront** (`storefront/`): redeploy on Vercel (production deployment of the merge commit).
   ✅ The home page loads. In marketplace mode, search shows the filter bar.
4. **POS API** (`pos_backend/`): Railway → the POS service → deploy the merge commit (or it deploys automatically from `main`).
   ✅ `curl -s https://posmasspare-parts-production.up.railway.app/api/health` returns 200.
5. **POS frontend** (`pos_frontend/`): redeploy.
   ✅ The login page loads.

---

## Straight after

### A1. Raise the payout hold to 7

Admin console → **Admin → Settings**. Set **Payout hold (days)** to **7** and click **Save**. Enter your password and code when the step-up window opens.

✅ "Saved". If the save is refused with "Payout hold (days) must be at least N", use the N shown. Until this is done, **every** settings save is refused.

### A2. Run the integrity check again

The same command as B2, with the output saved to `integrity-after-…txt`.

✅ Check 4 now reads `7 day(s); minimum allowed: 7; valid`. Checks 1, 2, 5 and 6 show the same as before (nothing new). Check 3 shows the same payouts as before, none new. Run it once more after A4: payouts you marked failed are no longer checked, and those you corrected with an adjustment are listed under "already corrected". When nothing else is left, it ends with "No problems found." (exit code 0).

### A3. Send the seller notice

Send `SELLER_NOTICE.md`, with **[DATE]** replaced by today's date.

### A4. Handle old mismatched payouts (only if B2 check 3 found any)

- **`in_payout`**: Admin → Finance → that run → **Mark failed**, with the reason "Total did not match its entries (pre-fix payout)". Its entries go back to payable and the next run pays the correct amount. The bank export refuses these payouts until you do this.
- **`paid` (overpaid)**: Admin → Finance → seller → **Add adjustment**, `−(netCents − linkedSumCents)`, with the reason "Correction: return refund not deducted in payout <id>". The payout id must be in the reason: that is how the integrity check knows it's corrected. Tell the seller first. **Never edit the old payout**, and never deduct again for a payout the check lists as "already corrected".

### A5. 10-minute live check (no real orders)

| # | Check | What you should see |
| --- | --- | --- |
| 1 | Storefront, marketplace mode: open a category and a product | Photos load. DevTools Console has no `ERR_BLOCKED_BY_RESPONSE.NotSameOrigin`. Run `curl -sI <api-url>/api/public/stores/<a-store-slug>/logo \| grep -i cross-origin-resource-policy` and you should see `cross-origin`. |
| 2 | Console: log in as an admin | The password step, then the code by email or SMS, then the dashboard. "Resend code" counts down from 60 and works once it reaches 0. |
| 3 | Admin → Settings: change nothing important (for example re-save the courier name) | The step-up window asks for password and code, then "Saved". Admin → Audit log shows `settings.update`. |
| 4 | POS: search a full SKU (for example one with a hyphen) and part of one | The product is found both ways. |
| 5 | Storefront: switch the language to **සිංහල**, then **தமிழ்** | Pages render in each language, with no English-only new labels on My account → Addresses ("Edit"). |
| 6 | Log in to the console with a customer-only account | A "no access" page with "Log out" and "Go to the storefront" (pointing at `<storefront-url>`, not localhost). |

Don't place orders, don't create a payout run, and don't mark anything paid during this check.

### A6. Remove the read-only user

When you've finished: Atlas → Database Access → delete `apexora_readonly` (or let it expire).

---

## If something goes wrong

### Rolling back each app

| App | How | Notes |
| --- | --- | --- |
| Marketplace API | Redeploy the previous deployment (or the previous commit on `main`) | See the payout warning below. |
| Console | Redeploy the previous build | Safe. The resend button and no-access page go away. |
| Storefront | Vercel → Deployments → previous production → **Promote to production** | Safe. |
| POS API | Railway → Deployments → previous → **Redeploy** | Safe. SKU search goes back to the old matching. |
| POS frontend | Redeploy the previous build | Safe. |

**Payout warning for an API rollback:** the new code generates draft runs in which internal settlements are only *claimed* (entries `in_payout`) until the run is approved. The old code doesn't settle those on approval. **If a payout run was created after the deploy and is still a draft, approve it (or remove its internal sellers) with the new code before rolling back the API.** If you can't, after the rollback these entries stay `in_payout`; tell the developer, and don't delete anything. To avoid this, don't create a payout run until you're happy with the deploy (the weekly job only runs on the payout day).

### Is a database restore needed?

Almost never for this release. It changes no data on deploy and has no migration.

- **No restore** for: an app failing to start, UI bugs, a refused settings save (raise the hold), integrity check findings (fixed with adjustments, never by editing data), or a rollback.
- **Restore only** if data was destroyed or corrupted, for example someone ran a write script against production by mistake, or collections are missing. Restore from the B4 snapshot (Atlas → Backup → Restore → to a **new** cluster first, check it, then switch the API's `MONGO_URI`). Orders and payments made after the snapshot would be lost, so decide with the business first.
