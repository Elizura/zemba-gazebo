# Zemba Gazebo

Zemba Gazebo (ዜምባ ጋዜቦ) is a restaurant near Summit Fiyel Bet, Addis Ababa. This repo holds three parts:

| Part | Who uses it | Where it lives | Hosted on |
| --- | --- | --- | --- |
| **Public website** | Customers | `index.html` (repo root) | GitHub Pages |
| **Waiter tool** | Waiters, after logging in | `worker/public/index.html` + `staff.js` | Cloudflare Worker |
| **Admin site** | The owner/manager, separate login | `worker/public/admin/` | same Cloudflare Worker |

The waiter tool and admin site share one Cloudflare Worker (`worker/`), which also holds the API, the links.et key and the D1 database of payments. Nothing secret is ever sent to a browser.

```
index.html, .nojekyll       public website (static, no build step)
photos/                     real photos for the website (stills from the restaurant's TikTok, WebP)
worker/
  wrangler.toml             Worker settings: receiving account, time limit, database, domains
  public/                   pages the Worker serves
    index.html, staff.js    waiter tool: log in, scan CBE receipt QR, auto-verify
    admin/                  admin site: totals, breakdowns, every scan, staff access, activity
    app.css, jsQR.js        shared styles; QR decoder (jsQR 1.4.0, Apache-2.0)
  src/
    index.js                router, security headers, error handling, daily cleanup
    login.js, sessions.js   logins (waiter / admin), server-side sessions, lockout
    verify.js, checks.js    receipt verification via links.et and the five checks
    admin.js                admin API (summary, payments, CSV, sessions, password)
    db.js, http.js, auth.js rate limits, audit log, request parsing, crypto helpers
  migrations/               D1 schema, applied in order by wrangler
  test/                     node --test, no network (links.et mocked, D1 = node:sqlite)
```

## How a payment is verified

The waiter types only the table number, then scans the QR on the customer's CBE or Telebirr receipt. Telebirr is accepted once the admin enters the restaurant's Telebirr account name under **Settings**; its QR holds the transaction number, and the amount recorded is what the restaurant received after Telebirr's fee (`settledAmount`). Only the QR is accepted: if the customer shows the app's "Transaction detail" screen, the waiter asks them to tap **View receipt**, which shows the receipt with its QR. Verification starts by itself. The Worker asks [links.et](https://links.et/docs) to fetch the real receipt from CBE and accepts it only if:

1. Status is COMPLETED, and it is a CBE receipt (other banks are refused).
2. It was paid to **Zemba Gazebo Plc**, account ending **6348**.
3. The transferred amount (not including fees) covers the bill. Anything over is recorded as "over the bill".
4. The bank payment time is at most **5 minutes** before the scan.
5. The FT reference has not been accepted before (enforced by a unique index).

Every scan is stored, accepted or not, with the table, the reasons, the CBE receipt link and the full receipt data. The waiter app shows today's scans but never the receipt link. The admin sees everything.

## Security

- **Two separate logins.** There is one shared waiter account (password only); the admin has its own password. A waiter session cannot open anything under the admin site.
- **Sessions** are random tokens in `HttpOnly; Secure; SameSite=Strict` cookies. Only their SHA-256 is stored, so the admin can sign out any device and a database copy contains no usable sessions. Waiter sessions last 16 hours; admin sessions 12 hours, ending after 2 idle hours.
- **Lockout:** 5 wrong admin passwords (10 for waiters) from one IP blocks that IP for 15 minutes. Every login, failure, sign-out, password change and CSV export goes in the activity log.
- **Rate limits:** 20 scans a minute per phone, 3,000 a day overall, to protect the links.et quota.
- **Cross-site requests** are refused: every POST must come from the app's own origin, as JSON.
- **Input checks** on every field (table, bill, name, receipt link host, date ranges). The links.et key is only ever sent to links.et.
- **Headers:** strict Content-Security-Policy (no inline scripts), HSTS, no framing, no referrer, camera only for the app itself, `noindex`.
- **Errors** are logged on the Worker with a request id; the browser gets a plain message, never internals.
- The waiter password can be changed from the admin site (stored as a PBKDF2 hash). Changing it signs every waiter out.

## Setup and deploys

Needs Node.js 22.5 or newer and the Cloudflare account that owns the Worker.

```sh
cd worker
npm install
npx wrangler login
```

Secrets (once; never committed):

```sh
npx wrangler secret put LINKS_API_KEY    # links.et key
npx wrangler secret put WAITER_PASSWORD  # first shared waiter password
npx wrangler secret put ADMIN_PASSWORD   # admin password, different from the waiters'
npx wrangler secret delete SESSION_SECRET  # optional: no longer used
```

Deploy (applies any new database migrations first, then publishes):

```sh
npm run deploy
```

The existing live database was created before migrations were tracked. `0001_payments.sql` only uses `IF NOT EXISTS`, so the first `npm run deploy` safely records it and then applies `0002_accounts.sql`, keeping all existing payments.

Local development: put `WAITER_PASSWORD=…`, `ADMIN_PASSWORD=…` and `LINKS_API_KEY=…` in `worker/.dev.vars` (git-ignored), then `npm run dev` and open http://localhost:8787 (waiters) or http://localhost:8787/admin/.

Tests: `cd worker && npm test`. They also run on every push (GitHub Actions).

### Settings (`worker/wrangler.toml`)

| Setting | Default | Meaning |
| --- | --- | --- |
The receiving account (name exactly as CBE prints it, full account number) and the time limit are set on the admin page under **Settings**; those values win over the defaults below.

| `RECEIVER_NAME` | Zemba Gazebo Plc | Who receipts must be paid to |
| `RECEIVER_ACCOUNT_LAST4` | 6348 | Last digits of the receiving CBE account |
| `MAX_AGE_MINUTES` | 5 | Oldest payment accepted, measured to the scan |
| `MAX_FUTURE_MINUTES` | 2 | Bank clock drift allowed |
| `PAYMENT_TIME_SHIFT_MINUTES` | 0 | Set to -180 if real payments all show as "3 hours ago" |
| `BUSINESS_DAY_START_HOUR` | 0 | Hour the business day starts, Addis time |

## Domain

There is no server with an IP address to point at. GitHub Pages and Cloudflare Workers are reached through DNS names, so the domain is connected like this (using `example.com` for the real domain):

| Address | Serves | How |
| --- | --- | --- |
| `example.com` and `www.example.com` | public website | GitHub Pages custom domain |
| `staff.example.com` | waiter tool | Worker custom domain |
| `admin.example.com` | admin site | Worker custom domain (opens the admin page at `/`) |

1. **Put the domain on Cloudflare** (free plan): Cloudflare dashboard → Add a domain → copy the two nameservers it gives → set them at the registrar where the domain was bought. Worker custom domains need the domain's DNS to be on Cloudflare.
2. **Waiter and admin addresses:** uncomment `routes` in `worker/wrangler.toml` with the real names and run `npm run deploy`. Cloudflare creates the DNS records and certificates itself.
3. **Public website:** in Cloudflare DNS add `CNAME www → elizura.github.io` and, for the bare domain, the four GitHub Pages records `A @ 185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`, all **DNS only** (grey cloud). Then add a `CNAME` file containing `example.com` to the repo root and set the same domain in GitHub → Settings → Pages, and tick "Enforce HTTPS" once it is offered.

The old `zemba-receipts.<account>.workers.dev` address keeps working alongside the custom domains (the admin site is at `/admin/` there).
