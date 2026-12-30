# NetGauge <img src="frontend/public/assets/favicon.svg" alt="NetGauge logo" width="32" height="32" style="vertical-align: middle;">

> An internet speed test that measures the path to a fixed, distant server, so you can see what your connection does for content that is not hosted next door.

[![Live](https://img.shields.io/badge/demo-live-success)](https://netgauge.pages.dev/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](#license)

**[Try it](https://netgauge.pages.dev/)** · **[Learn how it works](https://netgauge.pages.dev/learn)**

> NetGauge is an independent project and is not affiliated with or endorsed by Ookla.

## Why this exists

Most speed tests pick the nearest server, so they mostly report how fast your link to your own ISP is. In a country where much of the content people use is served from Europe, Asia or the US, that is not what they experience. NetGauge was built after noticing that customers on very different packages (8 to 63 Mbps) saw much smaller differences than expected when they used international content.

The test server is in Amsterdam, on purpose. Every test, from anywhere, measures the same long path, so results are comparable between users and over time. A short path would hide the effect of distance, routing and the TCP window/RTT limit that bounds a single connection's throughput.

## What a test does

1. **Latency and jitter** against the server, with outlier removal on the samples.
2. **Download:** several parallel streaming connections (4 by default, adjusted to the measured latency and jitter, up to 8). The first 2 seconds are excluded as warm-up. The test runs about 15 seconds and can stop earlier once the speed is stable.
3. **Upload:** the same idea using parallel XHR uploads of a reusable 5 MB blob.
4. **Loaded latency** is measured during the transfers, which exposes bufferbloat.
5. **Confidence score** (0 to 100) from sample count, duration, volume transferred, variance and thread failures, shown with warnings when a result is weak.

Results, a live speed graph and the last 50 tests are kept in your browser's local storage. Nothing is sent to a server except the test traffic itself.

## Data limits

The server pays for every byte it sends, so download traffic is capped:

| Limit | Default | Setting |
|-------|---------|---------|
| Per client IP | 2048 MB per hour | `TRANSFER_BUDGET_MB_PER_HOUR` |
| Whole server | 5 GB per day | `TRANSFER_BUDGET_GB_PER_DAY` |
| One streaming download | 30 seconds | `MAX_STREAM_SECONDS` |

Over a limit the API answers `429` with `Retry-After`, and the page tells the user when to try again. If the limit is reached during a test, the test ends early and the result carries a warning. Clients behind one shared IP share that IP's allowance. Setting a limit to `0` turns it off. See [Deployment](docs/DEPLOYMENT.md).

## Architecture

```
Browser ──► Cloudflare Pages (static frontend, frontend/public)
   │
   └──────► Railway (Node + Express API, backend/, Amsterdam)
              /api/ping  /api/download  /api/upload  /api/info  /health
```

- **Frontend:** static HTML, CSS and JavaScript (ES modules), with the heavy work in Web Workers. There is no framework. Icons come from `lucide` loaded from unpkg. It is installable as a PWA.
- **Backend:** Express 5 on Node 22 or newer. Random data comes from a pre-generated 1 MB buffer. Protections: helmet headers, CORS allow-list, request rate limiting on the light endpoints, a circuit breaker on concurrent requests, byte budgets on downloads, size caps, and structured logs with Prometheus metrics.
- **Frontend server:** `frontend/server.js` is a small Express static server with the same security headers, used for local development. In production, Cloudflare Pages serves the files and `frontend/public/_headers` sets the headers.

More detail in [Architecture](docs/ARCHITECTURE.md) and [Design](docs/DESIGN.md).

## Run it locally

Requires Node 22 or newer.

```bash
git clone https://github.com/ny-collins/netgauge.git
cd netgauge

(cd backend && npm install)
(cd frontend && npm install)

# terminal 1: API on :3000
cd backend && npm run dev

# terminal 2: frontend on :8080 (API_URL lets the Content-Security-Policy allow the local API)
cd frontend && API_URL=http://localhost:3000 npm start
```

On `localhost` the frontend talks to `http://localhost:3000` automatically. Speeds against a local server are not meaningful: they only test your loopback interface.

### Tests

```bash
(cd backend && npm test)
(cd frontend && npm test)
```

### Audit script

`./audit.sh` checks the live deployment in 11 phases: latency from your location, Cloudflare location, backend cold start, CORS, caching, response consistency, security headers and TLS, protocol support (IPv6, HTTP/2, compression), load and rate limiting, error handling, and frontend pages. It sends real requests to production, including a load test against the rate limiter. `--skip-cold-start` skips the 5 minute cold-start phase.

## Documentation

- **[Architecture](docs/ARCHITECTURE.md)** - components, test flow and API reference
- **[Design](docs/DESIGN.md)** - design decisions and rationale
- **[Deployment](docs/DEPLOYMENT.md)** - deploying, configuration and cost control
- **[Security](docs/SECURITY.md)** - security model

## License

MIT. See [LICENSE](LICENSE).
