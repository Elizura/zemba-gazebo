# CBE receipt verifier (test version)

Waiters open the staff page (served by the Worker, or at `/staff/` on the website), log in with the shared waiter password, type the table and bill, and scan the QR code on the customer's CBE receipt. A Cloudflare Worker asks [links.et](https://links.et/docs) to fetch the real receipt from CBE and accepts it only if:

1. The status is COMPLETED (CBE only; other banks are refused).
2. It was paid to **Zemba Gazebo Plc**, account ending **6348**.
3. The transferred amount (not the total with fees) covers the bill. Anything over is shown as "over the bill".
4. The bank payment time is no more than **5 minutes** before the scan. When CBE shows the time to the minute only, the rest of that minute is allowed.
5. The FT reference has not already been accepted (enforced by a unique index in the database).

The waiter fills in the table and bill first; scanning the QR then verifies by itself, with no button and no link shown. Each scan keeps the CBE receipt link and the full receipt data CBE returned, in the database, for records.

Accepted payments are that day's revenue (Addis Ababa calendar day). Rejected scans are kept, with the reason, but not counted.

```
staff/            the page waiters use (static, served with the site)
  index.html      login, QR scan or photo, result, day's payments
  config.js       address of the Worker
  jsQR.js         QR decoder (jsQR 1.4.0, Apache-2.0)
worker/           Cloudflare Worker: holds LINKS_API_KEY, runs the checks, stores payments in D1
  src/checks.js   the five checks
  schema.sql      payments table
  test/           node --test (no network)
```

## One-time setup

You need a free Cloudflare account and Node.js 20 or newer.

```sh
cd worker
npm install
npx wrangler login
npx wrangler d1 create zemba-revenue     # copy the database_id it prints into wrangler.toml
npm run db:init                          # creates the payments table
npx wrangler secret put LINKS_API_KEY    # paste the links.et key
npx wrangler secret put WAITER_PASSWORD  # the shared waiter password
npx wrangler secret put SESSION_SECRET   # any long random string
npm run deploy                           # prints https://zemba-receipts.<you>.workers.dev
```

Open the address `npm run deploy` printed: the Worker serves the staff page itself, so that's the waiters' page. Bookmark it or add it to the phone's home screen.

To serve the page from GitHub Pages at `/staff/` instead, put the Worker address in `staff/config.js` and add the Pages origin to `ALLOWED_ORIGINS` in `wrangler.toml`, then redeploy.

## Updating an existing install

Databases created before `receipt_json` existed need one migration: `npm run db:migrate`, then `npm run deploy`.

## Settings (`worker/wrangler.toml`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `RECEIVER_NAME` | Zemba Gazebo Plc | Who receipts must be paid to |
| `RECEIVER_ACCOUNT_LAST4` | 6348 | Last digits of the receiving CBE account |
| `MAX_AGE_MINUTES` | 5 | Oldest payment accepted, measured to the scan |
| `MAX_FUTURE_MINUTES` | 2 | Bank clock drift allowed |
| `PAYMENT_TIME_SHIFT_MINUTES` | 0 | Set to -180 if real payments all show as "3 hours ago" |
| `BUSINESS_DAY_START_HOUR` | 0 | Hour the business day starts, Addis time |

## Tests

```sh
cd worker && npm test
```

## Not yet confirmed

This was built from links.et's documentation without a live call. On the first real receipt, check that the payment time and names come through correctly. If every real payment is rejected as "3 hours ago", set `PAYMENT_TIME_SHIFT_MINUTES = "-180"`.
