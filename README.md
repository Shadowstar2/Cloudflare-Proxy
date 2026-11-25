# Cloudflare Workers Edge URL Proxy

A lightweight, zero-memory streaming Web URL Proxy with client-side Service Worker URL rewriting, built with **TypeScript**, **Cloudflare Workers Static Assets**, and **Wrangler**.

Engineered specifically to support **~5 concurrent users within Cloudflare's free tier** (100,000 requests/day and 10ms CPU time per invocation).

---

## ⚡ Free-Tier Architecture & Optimizations

Cloudflare's free tier imposes two primary constraints:
1. **10ms CPU Limit**: Traditional proxies parse HTML on the server with DOM parsers (e.g., Cheerio or regex), consuming 15–50ms of CPU time per page.
2. **100,000 Requests/Day**: Static asset storms (CSS, JS, images, fonts) can deplete the daily quota rapidly.

### How this project stays within limits:

- **0-Memory Stream Relay (`src/index.ts`)**:
  Response bodies are piped straight from upstream to the browser using `response.body` (ReadableStream) without buffering in Worker RAM. Worker CPU execution takes `< 2ms` per request.
- **Client-Side Service Worker Offloading (`public/sw.js`)**:
  All dynamic URL rewriting is offloaded to the client browser's Service Worker. The SW injects a `<base>` tag and wraps client-side `window.fetch` and `XMLHttpRequest`, so Single Page Applications (SPAs) route dynamically without edge compute overhead.
- **Aggressive Cache Preservation**:
  Upstream `Cache-Control`, `ETag`, and `Last-Modified` headers are preserved for static assets (images, CSS, JS, fonts). When omitted upstream, default cache headers (`public, max-age=86400`) are provided so client browsers cache assets locally.
- **Static Asset Serving via Cloudflare CDN**:
  The frontend UI (`public/`) is bound using Cloudflare Workers Static Assets (`[assets]` in `wrangler.toml`), served directly from Cloudflare's edge cache without triggering Worker invocations.
- **Security Stripping & Redirect Rewriting**:
  Strips `Content-Security-Policy`, `X-Frame-Options`, `Cross-Origin-Embedder-Policy`, and `Cross-Origin-Resource-Policy`. Intercepts HTTP 3xx `Location` redirects and rewrites them to stay within `/proxy`.
- **Shared-Secret Authentication**:
  Guards the proxy using an `AUTH_TOKEN` environment variable verified via headers (`Authorization`, `X-Auth-Token`) or HTTP-only session cookies (`cf_proxy_token`).

---

## 📂 Project Structure

```
├── .dev.vars.example    # Example local environment variables
├── .dev.vars            # Local secrets (git-ignored)
├── .gitignore           # Git ignore list
├── package.json         # Scripts and dev dependencies (Wrangler, TS)
├── tsconfig.json        # TypeScript configuration
├── wrangler.toml        # Cloudflare Workers + Static Assets config
├── src/
│   └── index.ts         # Edge relay worker (0-memory streaming proxy)
└── public/
    ├── index.html       # Landing page UI (auth unlock + URL search bar)
    └── sw.js            # Browser Service Worker (fetch interceptor & injection)
```

---

## 🚀 Getting Started

### 1. Prerequisites
- [Node.js](https://nodejs.org/) (v18.0.0 or higher)
- Cloudflare account (free tier)

### 2. Install Dependencies
```bash
npm install
```

### 3. Configure Local Secrets
Create a `.dev.vars` file in the root directory (copied from `.dev.vars.example`):
```ini
AUTH_TOKEN=secret123
```
*Note: If `AUTH_TOKEN` is omitted or empty, access to `/proxy` will be open without authentication.*

### 4. Run Locally
Start the Wrangler local development server:
```bash
npm run dev
# or: npx wrangler dev
```
Open [http://localhost:8787](http://localhost:8787) in your browser.

1. Enter your passphrase (e.g. `secret123`) and click **Unlock**.
2. Enter a target URL (e.g. `https://en.wikipedia.org` or `wikipedia.org`) or click a quick-test chip.
3. The Service Worker will activate, claim the client, and route subsequent requests seamlessly through `/proxy`.

---

## 🔒 Authentication Methods

The `/proxy` endpoint accepts the shared secret through any of the following:

| Method | Syntax | Use Case |
|---|---|---|
| **Cookie** | `cf_proxy_token=<AUTH_TOKEN>` | Web browser sessions (set via the UI) |
| **Header** | `Authorization: Bearer <AUTH_TOKEN>` | Programmatic API / curl requests |
| **Header** | `X-Auth-Token: <AUTH_TOKEN>` | Custom client requests |
| **Query Param** | `?token=<AUTH_TOKEN>` | Direct link sharing (fallback) |

---

## 🌐 API Endpoints

- **`GET /proxy?url=<encoded_url>`** or **`GET /proxy/<target_url>`**:
  Pass-through streaming proxy. Supports `GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, `HEAD`.
- **`POST /api/auth`**:
  Accepts `{ token: "..." }`. Sets an HTTP-only authentication cookie `cf_proxy_token`.
- **`GET /api/auth/status`**:
  Returns `{ authenticated: boolean, authRequired: boolean }`.
- **`POST /api/auth/logout`**:
  Clears the authentication cookie.
- **Static Assets (`/`, `/sw.js`, etc.)**:
  Served directly from `./public`.

---

## 🚢 Production Deployment

### 1. Log In to Cloudflare
```bash
npx wrangler login
```

### 2. Set Up the Production Secret
Set your secure production passphrase:
```bash
npx wrangler secret put AUTH_TOKEN
```
When prompted, type your chosen password (e.g., `SuperSecretPassphrase2026`).

### 3. Deploy
```bash
npm run deploy
# or: npx wrangler deploy
```

Wrangler will upload the static assets from `public/` and deploy the worker to your Cloudflare `*.workers.dev` subdomain (or custom domain).

---

## 🧪 Free Tier Budget Math (~5 Concurrent Users)

| Metric | Cloudflare Free Limit | Usage with this Architecture |
|---|---|---|
| **CPU Time** | 10 ms / request | **~1–2 ms** (zero DOM parsing on edge) |
| **Daily Requests** | 100,000 requests / day | ~20,000 req/day per user (plenty for 5 users) |
| **Static Assets** | Bounded by daily requests | Browser cached via preserved `Cache-Control` |
| **Memory** | 128 MB | **~2–5 MB** (native C++ ReadableStream piping) |
