# Zemba Gazebo Restaurant

Website for Zemba Gazebo (ዜምባ ጋዜቦ), a restaurant near Summit Fiyel Bet, Addis Ababa.

A single static page (`index.html`): hero, the full menu with search and filters, coffee, delivery (0904 092 009) and directions. No build step. Served by GitHub Pages.

## Staff payments (test)

`/staff/` is a hidden page where waiters verify customers' CBE receipts and record the day's revenue. It needs the Cloudflare Worker in `worker/`. Setup: [RECEIPTS.md](RECEIPTS.md).
