// Where the staff page finds the API.
// Served by the Worker itself (workers.dev or a custom domain): same address, leave ''.
// Served from GitHub Pages: put the Worker address here and add the Pages origin to
// ALLOWED_ORIGINS in worker/wrangler.toml.
window.ZEMBA_API = location.hostname.endsWith('github.io') ? 'https://zemba-receipts.zemba-receipt-verifier.workers.dev' : '';
