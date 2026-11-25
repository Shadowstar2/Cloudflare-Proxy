# Shadow Proxy - Cloudflare Edge URL Relay

A fast, zero-memory streaming Web URL Proxy with client-side Service Worker URL rewriting, built with **TypeScript**, **HTMLRewriter**, **Cloudflare Workers Static Assets**, and **Cloudflare Pages Functions**.

Engineered to support **~5 concurrent users within Cloudflare's free tier** (100,000 requests/day and 10ms CPU time per invocation) and to handle complex, dynamic applications (such as YouTube and modern SPAs).

---

## ⚡ Features & Architecture

- **Enforced Login Gate (`run_worker_first = true`)**:
  All requests pass through `src/index.ts` before Cloudflare serves static assets. Unauthenticated requests to `/` or `/index.html` immediately 302 redirect to `/login` with `Cache-Control: no-store`.
- **1-Hour Sliding Session**:
  The `cf_proxy_token` cookie is set with `Max-Age=3600; Path=/; HttpOnly; Secure; SameSite=Lax` and refreshed on top-level navigation so inactive sessions lock after 1 hour.
- **YouTube & Polymer SPA Support**:
  Forwards POST JSON API calls (`/youtubei/v1/browse`, `/youtubei/v1/player`, `/youtubei/v1/next`) with their exact `Content-Type`, `X-YouTube-*` headers, and request bodies while rewriting `Origin` and `Referer` to `https://www.youtube.com/`.
- **Service Worker Credential Forwarding**:
  `public/sw.js` routes rogue root-relative requests and cross-origin calls (`*.googlevideo.com`, `*.ytimg.com`) with `credentials: 'include'` to ensure the session cookie is always present.
- **Streaming `HTMLRewriter`**:
  Uses Cloudflare's native Rust/C++ stream engine to rewrite attributes across `<a>`, `<link>`, `<script>`, `<img>`, `<iframe>`, `<form>`, `<video>`, `<audio>`, and `<source>` tags without server memory buffering.
- **Media Range Streaming**:
  Forwards HTTP `Range` and `If-Range` headers and preserves `Accept-Ranges` and `Content-Range` for 206 Partial Content video streaming.
- **Dual Deployment**:
  Works interchangeably on Cloudflare Workers (`*.workers.dev`) and Cloudflare Pages (`*.pages.dev`).

---

## 🚀 Getting Started

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Local Secrets
Create or edit `.dev.vars` (copied from `.dev.vars.example`):
```ini
AUTH_TOKEN=secret123
```

### 3. Run Locally
```bash
npm run dev
# or: npx wrangler dev
```
Open [http://localhost:8787](http://localhost:8787).
- Unauthenticated requests redirect to `/login`.
- Enter your passphrase (e.g. `secret123`) to unlock your 1-hour sliding session.
- Browse any site (e.g. `youtube.com`, `wikipedia.org`, or search queries).

---

## 🚢 Deployment Options

### Option A: Cloudflare Workers (*.workers.dev)
1. Set the production secret:
   ```bash
   npx wrangler secret put AUTH_TOKEN
   ```
2. Deploy the Worker and Static Assets:
   ```bash
   npm run deploy
   ```

### Option B: Cloudflare Pages (*.pages.dev)
1. Push this repository to GitHub or GitLab.
2. In the Cloudflare Dashboard, go to **Compute (Workers) > Pages > Create a project**.
3. Select your repository:
   - **Build command**: `npm run build`
   - **Build output directory**: `public`
4. In **Settings > Environment variables**, add `AUTH_TOKEN` as an encrypted secret.
