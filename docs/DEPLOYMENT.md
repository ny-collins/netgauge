# Deployment Guide

NetGauge has two deployable parts:

| Part | Where | Source | What it is |
|------|-------|--------|------------|
| Frontend | Cloudflare Pages, project `netgauge` | `frontend/public` | Static files; headers come from `frontend/public/_headers` |
| Backend | Railway (Amsterdam) | `backend/` | Node + Express API; start command `npm start`; Railway injects `PORT` |

The backend must not sit behind a CDN or tunnel that terminates TCP in a nearer city, because the test is meant to measure the real path to the server.

## Backend

### Setup on Railway

1. Point the service at this repository with the root directory set to `backend`.
2. Node 22 or newer is required (`engines` in `backend/package.json`).
3. Set the variables below in the service's Variables tab.
4. Check `https://<your-backend>/health`.

### Environment variables

`backend/.env.example` documents every variable with its default. The ones that matter in production:

| Variable | Default | Purpose |
|----------|---------|---------|
| `CORS_ORIGIN` | `*` | Allowed browser origins, comma separated. Set it to the frontend origin, for example `https://netgauge.pages.dev`. |
| `SERVER_LOCATION` | `EU WEST (Amsterdam, Netherlands)` | Location text shown in the app. |
| `NODE_ENV` | `development` | Use `production`. |
| `MAX_DOWNLOAD_SIZE_MB` | `50` | Cap for a sized download request. |
| `MAX_UPLOAD_SIZE_MB` | `20` | Cap for one upload request. |
| `MAX_INFLIGHT_REQUESTS` | `100` | Circuit breaker: concurrent requests per instance before `503`. |
| `RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS` | `120`, `60000` | Request-count limit on `/api/ping`, `/api/ping-batch`, `/api/info`, `/api/test`. |
| `TRANSFER_BUDGET_MB_PER_HOUR` | `2048` | Download bytes per client IP per window. `0` turns it off. |
| `TRANSFER_BUDGET_WINDOW_MS` | `3600000` | Window for the per-IP budget. |
| `TRANSFER_BUDGET_GB_PER_DAY` | `5` | Download bytes across all clients per 24 hours. `0` turns it off. |
| `MAX_STREAM_SECONDS` | `30` | A streaming download is closed after this long. |
| `ENABLE_METRICS` | `true` | Serves Prometheus metrics at `/metrics`. That endpoint has no authentication; set `false` if you do not scrape it. |
| `LOG_LEVEL` | `info` | Log verbosity. |

### Cost control

Egress is the cost that scales with use. The byte budgets above bound it from inside the app:

- Per IP: 2048 MB an hour by default. One 15 second test is about 120 MB at 63 Mbps and about 940 MB at 500 Mbps.
- Global: 5 GB a day by default. At Railway's egress price of $0.05 per GB that is at most about $7.50 a month.

The budgets are kept in memory, so they are per instance and reset when the process restarts. Also set a usage limit in the Railway dashboard (Billing, Usage); it is the only cap that survives restarts and misconfiguration. Check the plan's included usage and price in your own dashboard, because the published figures differ between pages.

### Scaling

The circuit breaker, request rate limiter and byte budgets are per instance. With three replicas, each keeps its own counters, so the effective limits are three times higher. A shared store such as Redis would be needed for exact limits.

## Frontend

### Deploying to Cloudflare Pages

```bash
cd frontend
npm run build:css                      # only if CSS files changed: rebuilds public/css/main.css
npm run build                          # syncs the version into sw.js and the HTML files
npx wrangler pages deploy public --project-name netgauge
```

Cloudflare Pages serves static files only, so security headers are taken from `frontend/public/_headers`, not from `server.js`.

### Where the backend URL lives

If the backend URL changes, update all of these and redeploy the frontend:

1. `frontend/public/js/config.js`: the default `apiBase`.
2. `frontend/public/_headers`: `connect-src` in the Content-Security-Policy.
3. `frontend/server.js` and `frontend/.env.example`: the default `API_URL` (used only by the local frontend server).
4. `audit.sh`: `BACKEND_URL`.
5. On the backend: `CORS_ORIGIN` must contain the frontend origin.

`frontend/tests/branding.test.js` fails if the URLs in these files disagree.

### Content-Security-Policy and inline scripts

The policy allows inline scripts only by SHA-256 hash. If you edit an inline `<script>` in any HTML page, recompute its hash and update it in both `frontend/public/_headers` and `frontend/server.js`. The CSP test in `frontend/tests/branding.test.js` checks every HTML page.

### Running the frontend server (local or non-Pages hosting)

```bash
cd frontend
PORT=8080 API_URL=http://localhost:3000 npm start
```

`API_URL` only feeds the CSP `connect-src`. Without the right value the browser blocks calls to the API.

## Verify a deployment

```bash
curl -s https://netgauge-backend.up.railway.app/health
curl -s -D - -o /dev/null -H "Origin: https://netgauge.pages.dev" \
  https://netgauge-backend.up.railway.app/api/ping | grep -i access-control
curl -s -o /dev/null -w "%{http_code} %{size_download}\n" \
  "https://netgauge-backend.up.railway.app/api/download?size=1"
curl -sI https://netgauge.pages.dev | grep -i -E "content-security|strict-transport"
```

Then open the site with the browser console open: there should be no Content-Security-Policy violations, the server location text should replace "Finding optimal server...", and a test should complete.

## Troubleshooting

**"Finding optimal server..." never changes.** The browser cannot reach the API. Look for a Content-Security-Policy violation (the backend URL is missing from `connect-src`) or a CORS error (`CORS_ORIGIN` does not include the frontend origin).

**Start button does nothing.** JavaScript failed to initialise. Check the console.

**Tests fail immediately.** The backend is unreachable, the circuit breaker is returning `503`, or a data limit is returning `429`.

**"You have used up the data allowance for this connection".** The client IP reached `TRANSFER_BUDGET_MB_PER_HOUR`. It resets at the end of the window; the message says when.

**"The test server has reached its daily data limit".** The global `TRANSFER_BUDGET_GB_PER_DAY` is used up. Raise it or wait for the 24 hour window to reset.
